import { randomBytes } from "node:crypto";
import type { DB } from "./db.ts";
import type { AppStore } from "./store.ts";
import { log } from "./log.ts";

// State-coherent edge cache: the gateway half.
//
// nginx caches every shareable GET for a long time, under a key built (by njs,
// deploy/nginx/ia_edge.js) from the current epochs of exactly the state
// app tables that path reads. Writes bump those epochs inside the commit
// transaction; this class copies them into nginx shared memory, so the next
// read of an affected path misses and everything else keeps being served by
// nginx without touching Node or the model.
//
// Ordering is what makes it correct:
//   - an epoch is bumped in the same SQLite transaction as the write, and the
//     gateway reads state only after nginx has computed the key, so content is
//     never older than the key it is stored under;
//   - a write's response is held until its new epochs are in nginx (ensure()),
//     so whoever wrote always reads their own write; no cookie, no TTL guess.
// If nginx can't be reached (no njs, restarted, misconfigured) `synced` turns
// false and the gateway falls back to short TTLs plus the ia_fresh cookie.

export interface EdgeStats {
  enabled: boolean;
  synced: boolean;
  instance: string;
  pushes: number;
  failures: number;
  last_push_ms: number | null;
  last_error: string | null;
  routes: number;
  epoch: number;
}

export class EdgeSync {
  private db: DB;
  private store: AppStore;
  private url: string;
  readonly enabled: boolean;
  readonly instance: string;
  synced = false;
  private lastSent = "";
  private lastFull = 0;
  private inflight: Promise<void> | null = null;
  private routes = new Map<string, string>();
  private routesReadAt = 0;
  private epoch = 0;
  private stats = { pushes: 0, failures: 0, last_push_ms: null as number | null, last_error: null as string | null };
  private timer: NodeJS.Timeout | null = null;

  constructor(db: DB, store: AppStore, url: string, enabled: boolean) {
    this.db = db;
    this.store = store;
    this.url = url;
    this.enabled = enabled && !!url;
    // The app database's id plus a new id per gateway start: a wiped database or
    // a deploy that changes response formats never serves bodies cached before.
    this.instance = `${store.instance}.${randomBytes(3).toString("hex")}`;
  }

  start(): void {
    if (!this.enabled) return;
    void this.sync(true);
    // Cheap change detection (one small SELECT); a full push every 2 s re-seeds
    // nginx after it restarts (its shared memory starts empty).
    this.timer = setInterval(() => void this.sync(Date.now() - this.lastFull > 2_000), 25);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // Resolves once nginx holds every epoch committed before the call.
  async ensure(): Promise<void> {
    if (!this.enabled || !this.synced) return;
    await this.sync(false);
  }

  getStats(): EdgeStats {
    return { enabled: this.enabled, synced: this.synced, instance: this.instance, ...this.stats, routes: this.routes.size, epoch: this.epoch };
  }

  private snapshot() {
    const epochs: Record<string, number> = {};
    let global = 0;
    for (const [t, e] of Object.entries(this.store.allEpochs())) {
      epochs[t] = e;
      global += e;
    }
    if (Date.now() - this.routesReadAt > 500) {
      this.routesReadAt = Date.now();
      this.routes = new Map(
        (this.db.prepare("SELECT route, deps FROM edge_routes").all() as { route: string; deps: string }[]).map((r) => [r.route, r.deps]),
      );
    }
    this.epoch = global;
    return { instance: this.instance, global, epochs, routes: Object.fromEntries(this.routes) };
  }

  sync(full: boolean): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    // While nginx is unreachable, retry only on the 2 s rhythm (not every tick).
    if (!full && !this.synced) return Promise.resolve();
    // One push at a time; a caller arriving mid-push gets a follow-up with the
    // newest state (a no-op if nothing changed meanwhile).
    if (this.inflight) return this.inflight.then(() => this.sync(full));
    let body: string;
    try {
      body = JSON.stringify(this.snapshot());
    } catch (e) {
      log.warn("edge.snapshot_failed", { error: (e as Error).message });
      return Promise.resolve();
    }
    if (!full && body === this.lastSent && this.synced) return Promise.resolve();
    const t0 = Date.now();
    this.inflight = (async () => {
      try {
        const res = await fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await res.arrayBuffer();
        if (!this.synced) log.info("edge.synced", { instance: this.instance });
        this.synced = true;
        this.lastSent = body;
        this.lastFull = Date.now();
        this.stats.pushes++;
        this.stats.last_push_ms = Date.now() - t0;
        this.stats.last_error = null;
      } catch (e) {
        this.stats.failures++;
        this.stats.last_error = (e as Error).message;
        if (this.synced) log.warn("edge.unsynced", { error: (e as Error).message });
        this.synced = false;
        this.lastFull = Date.now(); // back off to the 2 s full-sync rhythm
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}
