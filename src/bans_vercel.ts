import { activeBans } from "./bans.ts";
import type { Config } from "./config.ts";
import { type DB, event } from "./db.ts";
import { log } from "./log.ts";
import { VercelApi } from "./vercel.ts";

// IP bans, enforced by the Vercel Firewall (hosted deployments).
//
// The same `ip_bans` table as on EC2 (src/bans.ts: ban_ip, unban_ip, `ia ban`),
// with the same limits. Instead of a list file for nginx's root helper, this
// keeps the project's firewall IP rules equal to the active bans: one "deny"
// rule per address for IA_PUBLIC_HOST. Only rules whose note starts with the
// marker below are ours; rules made by hand in the dashboard are never touched.

const MARK = "thinking-backend ban";
const FULL_EVERY_MS = 10 * 60_000;

export class VercelBans {
  private db: DB;
  private api: VercelApi;
  private host: string;
  private last: string | null = null;
  private lastFull = 0;
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  readonly enabled: boolean;

  constructor(db: DB, cfg: Config) {
    this.db = db;
    this.api = new VercelApi(cfg);
    this.host = cfg.publicHost;
    this.enabled = cfg.ipBans && this.api.configured && !!this.host;
    if (cfg.ipBans && !this.enabled) log.warn("bans.vercel_not_configured", { need: "VERCEL_TOKEN, VERCEL_PROJECT_ID and IA_PUBLIC_HOST; bans are recorded but not enforced" });
  }

  start(): void {
    if (!this.enabled) return;
    void this.sync();
    this.timer = setInterval(() => void this.sync(), 10_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // Talks to Vercel only when the set of banned addresses changed, plus a full
  // comparison every 10 minutes (a rule removed by hand comes back; a ban that
  // expired while this process was down goes away).
  async sync(): Promise<{ added: number; removed: number } | null> {
    if (!this.enabled || this.busy) return null;
    const want = activeBans(this.db).map((b) => b.ip).sort();
    const key = want.join("\n");
    if (key === this.last && Date.now() - this.lastFull < FULL_EVERY_MS) return null;
    this.busy = true;
    try {
      const have = (await this.api.firewallIps()).filter((r) => r.hostname === this.host && (r.notes ?? "").startsWith(MARK));
      const haveIps = new Set(have.map((r) => r.ip));
      let added = 0;
      let removed = 0;
      for (const ip of want) {
        if (haveIps.has(ip)) continue;
        await this.api.denyIp(ip, this.host, MARK);
        added++;
      }
      for (const r of have) {
        if (want.includes(r.ip)) continue;
        await this.api.removeIpRule(r.id);
        removed++;
      }
      this.last = key;
      this.lastFull = Date.now();
      if (added || removed) event(this.db, "info", "ip.bans_synced", { provider: "vercel", added, removed, active: want.length });
      return { added, removed };
    } catch (e) {
      log.warn("bans.vercel_sync_failed", { error: (e as Error).message });
      return null;
    } finally {
      this.busy = false;
    }
  }
}
