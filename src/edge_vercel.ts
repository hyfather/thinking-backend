import { createHash, randomBytes } from "node:crypto";
import type { Config } from "./config.ts";
import type { DB } from "./db.ts";
import type { Edge, EdgeStats } from "./edge.ts";
import type { AppStore } from "./store.ts";
import { log } from "./log.ts";
import { VercelApi } from "./vercel.ts";

// State-coherent edge cache on Vercel's CDN (hosted deployments).
//
// nginx can put our epochs into its cache key, so a write makes old entries
// unreachable. Vercel's cache key is fixed (method, URL, host), so here it is
// the other way round: every shareable answer is tagged with the tables it read,
// and a write deletes the tags of the tables it changed before it is answered.
//
//   Vercel-CDN-Cache-Control: public, max-age=<ttl>     kept by Vercel only
//   Vercel-Cache-Tag: ia,ia-t-<table>...,ia-p-<path>    what to delete it by
//   Cache-Control: no-cache                             browsers always revalidate
//
// Deleting after the fact leaves races that a keyed cache doesn't have, so an
// answer is only marked cacheable when all of these hold:
//   - the tables the path reads are known (learned from an earlier answer);
//   - none of them changed between the request arriving and the answer leaving
//     (an agent run can take seconds; its answer may describe older state);
//   - none of them changed in the last few seconds (a purge is still spreading);
//   - no purge has failed since the cache was last emptied.
// What is left is an answer already on the wire when a write commits; the purge
// is issued after the commit and so reaches Vercel after it. Because that is an
// argument about timing, not a guarantee, entries also expire (IA_VERCEL_EDGE_TTL_S).
//
// When a purge fails, `synced` turns false: nothing new is marked cacheable, the
// gateway falls back to short TTLs, and the whole cache is emptied before
// coherent caching resumes.

const ALL = "ia";
const QUIET_MS = 2_000; // after a change to a table, how long answers that read it stay uncached

interface Arrival {
  pathname: string;
  epochs: Record<string, number>;
}

export const tableTag = (t: string) => (/^[A-Za-z0-9_]{1,200}$/.test(t) ? `ia-t-${t}` : `ia-t-${createHash("sha256").update(t).digest("hex").slice(0, 24)}`);
export const pathTag = (p: string) => `ia-p-${createHash("sha256").update(p).digest("hex").slice(0, 24)}`;

export class VercelEdge implements Edge {
  readonly enabled: boolean;
  readonly instance: string;
  synced = false;
  private db: DB;
  private store: AppStore;
  private api: VercelApi;
  private ttlS: number;
  private settleMs: number;
  private purged: Record<string, number> = {}; // epochs Vercel is known to be clean for
  private changedAt = new Map<string, number>();
  private pending = new Set<string>(); // tags to delete with the next purge
  private routes = new Map<string, string>();
  private routesReadAt = 0;
  private inflight: Promise<void> | null = null;
  private lastTry = 0;
  private epoch = 0;
  private stats = { pushes: 0, failures: 0, last_push_ms: null as number | null, last_error: null as string | null };
  private timer: NodeJS.Timeout | null = null;

  constructor(db: DB, store: AppStore, cfg: Config) {
    this.db = db;
    this.store = store;
    this.api = new VercelApi(cfg);
    this.ttlS = Math.max(1, Math.min(cfg.edgeTtlS, cfg.vercelEdgeTtlS));
    this.settleMs = cfg.vercelPurgeSettleMs;
    this.enabled = cfg.edge && this.api.configured;
    this.instance = `${store.instance}.${randomBytes(3).toString("hex")}`;
    if (cfg.edge && !this.api.configured) log.warn("edge.vercel_not_configured", { need: "VERCEL_TOKEN and VERCEL_PROJECT_ID" });
  }

  start(): void {
    if (!this.enabled) return;
    void this.sync();
    this.timer = setInterval(() => void this.sync(), 100);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async ensure(): Promise<void> {
    if (!this.enabled || !this.synced) return;
    await this.sync();
  }

  getStats(): EdgeStats {
    return { provider: "vercel", enabled: this.enabled, synced: this.synced, instance: this.instance, ...this.stats, routes: this.loadRoutes().size, epoch: this.epoch };
  }

  private loadRoutes(): Map<string, string> {
    if (Date.now() - this.routesReadAt > 500) {
      this.routesReadAt = Date.now();
      try {
        const rows = this.db.prepare("SELECT route, deps FROM edge_routes").all() as { route: string; deps: string }[];
        this.routes = new Map(rows.map((r) => [r.route, r.deps]));
      } catch (e) {
        log.warn("edge.routes_failed", { error: (e as Error).message });
      }
    }
    return this.routes;
  }

  noteRoute(pathname: string, deps: string): void {
    const key = `GET ${pathname}`;
    const had = this.loadRoutes().get(key);
    this.routes.set(key, deps);
    // Copies stored under the old set of tables would miss purges for the new ones.
    if (had !== undefined && had !== deps && this.enabled) {
      this.pending.add(pathTag(pathname));
      void this.sync();
    }
  }

  arrive(pathname: string): unknown {
    if (!this.enabled || !this.synced) return null;
    return { pathname, epochs: this.store.allEpochs() } satisfies Arrival;
  }

  cacheHeaders(arrival: unknown): Record<string, string> | null {
    const a = arrival as Arrival | null;
    if (!a || !this.enabled || !this.synced) return null;
    const deps = this.loadRoutes().get(`GET ${a.pathname}`);
    if (deps === undefined || deps === "-") return null;
    const tables = deps.split(",").filter(Boolean);
    if (tables.length > 100) return null; // Vercel allows 128 tags per response
    const now = this.store.allEpochs();
    const t = Date.now();
    for (const tbl of tables) {
      if ((now[tbl] ?? 0) !== (a.epochs[tbl] ?? 0)) return null;
      if ((now[tbl] ?? 0) !== (this.purged[tbl] ?? 0)) return null; // changed, purge not finished
      if (t - (this.changedAt.get(tbl) ?? 0) < QUIET_MS) return null;
    }
    return {
      "vercel-cdn-cache-control": `public, max-age=${this.ttlS}`,
      "vercel-cache-tag": [ALL, ...tables.map(tableTag), pathTag(a.pathname)].join(","),
    };
  }

  // Bring Vercel in line with the committed epochs. One purge at a time; a caller
  // arriving mid-purge gets a follow-up that covers anything committed meanwhile.
  private sync(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (this.inflight) return this.inflight.then(() => this.sync());
    let epochs: Record<string, number>;
    try {
      epochs = this.store.allEpochs();
    } catch (e) {
      log.warn("edge.snapshot_failed", { error: (e as Error).message });
      return Promise.resolve();
    }
    this.epoch = Object.values(epochs).reduce((a, b) => a + b, 0);
    let tags: string[];
    if (!this.synced) {
      // Start-up, or after a failed purge: empty everything, at most every 2 s.
      if (Date.now() - this.lastTry < 2_000) return Promise.resolve();
      tags = [ALL];
    } else {
      const now = Date.now();
      for (const [t, e] of Object.entries(epochs)) {
        if ((this.purged[t] ?? 0) !== e) {
          this.changedAt.set(t, now);
          this.pending.add(tableTag(t));
        }
      }
      if (this.pending.size === 0) return Promise.resolve();
      tags = [...this.pending];
    }
    this.pending.clear();
    this.lastTry = Date.now();
    const t0 = Date.now();
    this.inflight = (async () => {
      try {
        await this.api.deleteTags(tags);
        if (this.settleMs > 0) await new Promise((r) => setTimeout(r, this.settleMs));
        if (!this.synced) log.info("edge.synced", { instance: this.instance, provider: "vercel" });
        this.synced = true;
        this.purged = epochs;
        this.stats.pushes++;
        this.stats.last_push_ms = Date.now() - t0;
        this.stats.last_error = null;
      } catch (e) {
        this.stats.failures++;
        this.stats.last_error = (e as Error).message;
        if (this.synced) log.warn("edge.unsynced", { error: (e as Error).message, provider: "vercel" });
        this.synced = false;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}
