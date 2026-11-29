import { writeFileSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import type { Config } from "./config.ts";
import { type DB, event } from "./db.ts";
import { log } from "./log.ts";

// IP bans, enforced by nginx.
//
// The agent never touches nginx's configuration and cannot reload it: the worker
// runs unprivileged and sandboxed. What it can do is add an address to `ip_bans`
// (bounded: public addresses only, a maximum duration, a cap on how many). This
// module writes the active ones to a plain list, one address per line:
//
//   <data dir>/nginx-bans.list
//
// A root-owned systemd path unit (deploy/systemd/ia-bans.path) notices the change
// and runs deploy/ia-nginx-bans, which re-validates every line, writes
// /etc/nginx/ia-bans.conf, checks the configuration with `nginx -t` and reloads
// nginx, keeping the previous file if the check fails. nginx then answers 403 to
// those addresses before anything else looks at the request.

const MAX_ACTIVE = 500;

export interface Ban {
  ip: string;
  until: number;
  reason: string;
  by: string;
  created_at: number;
}

export function normalizeIp(input: string): string | null {
  let s = String(input).trim().toLowerCase();
  if (s.startsWith("::ffff:") && net.isIPv4(s.slice(7))) s = s.slice(7);
  if (net.isIPv4(s)) return s.split(".").map(Number).join(".");
  if (!net.isIPv6(s) || s.includes("%")) return null;
  return s;
}

// Addresses that must never be banned: this machine, private networks (a proxy or
// load balancer in front would be one), and whatever the operator lists in IA_BAN_NEVER.
export function protectedReason(ip: string, never: string[]): string | null {
  if (never.includes(ip)) return "it is on the operator's never-ban list";
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 127 || a === 0) return "it is this machine";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) {
      return "it is a private address (possibly a proxy in front of the site)";
    }
    if (a >= 224) return "it is not a visitor address";
    return null;
  }
  if (ip === "::1" || ip === "::") return "it is this machine";
  if (/^f[cd]/.test(ip) || /^fe[89ab]/.test(ip)) return "it is a private address";
  if (ip.startsWith("ff")) return "it is not a visitor address";
  return null;
}

export function activeBans(db: DB, now = Date.now()): Ban[] {
  return db.prepare("SELECT ip, until, reason, by, created_at FROM ip_bans WHERE until > ? ORDER BY until DESC").all(now) as unknown as Ban[];
}

// Write the list nginx's helper reads, if it changed. Returns true when it was rewritten.
export function syncBansFile(db: DB, dataDir: string): boolean {
  const file = path.join(dataDir, "nginx-bans.list");
  const want = activeBans(db).map((b) => b.ip).sort().join("\n") + "\n";
  let have: string | null = null;
  try {
    have = readFileSync(file, "utf8");
  } catch {
    /* not written yet */
  }
  if (have === want) return false;
  try {
    writeFileSync(file, want, { mode: 0o644 });
    return true;
  } catch (e) {
    log.error("bans.write_failed", { file, error: (e as Error).message });
    return false;
  }
}

export function banIp(db: DB, cfg: Config, input: string, hours: number, reason: string, by: string): { ok: true; ip: string; until: string } | { error: string } {
  if (!cfg.ipBans) return { error: "IP bans are switched off (IA_IP_BANS=0)" };
  const ip = normalizeIp(input);
  if (!ip) return { error: "not a single IPv4 or IPv6 address (ranges are not supported)" };
  const why = protectedReason(ip, cfg.banNever);
  if (why) return { error: `${ip} cannot be banned: ${why}` };
  const h = Math.min(cfg.banMaxHours, Math.max(1, Math.floor(hours)));
  const now = Date.now();
  const existing = db.prepare("SELECT 1 FROM ip_bans WHERE ip = ? AND until > ?").get(ip, now);
  if (!existing && activeBans(db, now).length >= MAX_ACTIVE) return { error: `already ${MAX_ACTIVE} active bans; lift some first or escalate` };
  const until = now + h * 3600_000;
  db.prepare(
    `INSERT INTO ip_bans (ip, until, reason, by, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(ip) DO UPDATE SET until = excluded.until, reason = excluded.reason, by = excluded.by`,
  ).run(ip, until, reason.slice(0, 300), by, now);
  event(db, "warn", "ip.banned", { ip, hours: h, reason: reason.slice(0, 300), by });
  syncBansFile(db, cfg.dataDir);
  return { ok: true, ip, until: new Date(until).toISOString() };
}

export function unbanIp(db: DB, cfg: Config, input: string, by: string): { ok: true; lifted: number } | { error: string } {
  const ip = input === "all" ? "all" : normalizeIp(input);
  if (!ip) return { error: "not an IP address" };
  const r = ip === "all" ? db.prepare("DELETE FROM ip_bans").run() : db.prepare("DELETE FROM ip_bans WHERE ip = ?").run(ip);
  if (r.changes) event(db, "warn", "ip.unbanned", { ip, by });
  syncBansFile(db, cfg.dataDir);
  return { ok: true, lifted: Number(r.changes) };
}

// Called by the worker every minute: forget expired bans and let nginx know.
export function expireBans(db: DB, dataDir: string): void {
  db.prepare("DELETE FROM ip_bans WHERE until <= ?").run(Date.now());
  syncBansFile(db, dataDir);
}
