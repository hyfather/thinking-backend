import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";

import type { DB } from "./db.ts";
import { log } from "./log.ts";

// Visitor traffic: one row per page view, in DuckDB (traffic.duckdb).
//
//   browser   site/public/track.js sends what only the browser knows (page, referrer,
//             screen, timezone, languages, ...) to POST /_ia/t on every page load
//   gateway   adds what only the server knows (IP, Host, User-Agent, visitor id) and
//             appends the hit to `traffic_inbox` in ia.sqlite: a microsecond, no model
//   worker    owns traffic.duckdb (DuckDB allows one writing process): moves the inbox
//             into it every few seconds, drops old rows, and answers the agents'
//             `traffic_stats` tool
//
// The agents only get aggregates over an allowlist of dimensions, never SQL: DuckDB
// has no per-statement authorizer like SQLite's, and a SELECT there can read files.
// (External access is switched off on the database as well.)

export interface Hit {
  hid: string;
  at: number;
  ip: string;
  host: string;
  path: string;
  referrer: string;
  user_agent: string;
  client: string; // the gateway's salted visitor hash (IP + user agent)
  session: string;
  language: string;
  languages: string;
  timezone: string;
  screen: string;
  viewport: string;
  dpr: number | null;
  color_depth: number | null;
  platform: string;
  cores: number | null;
  memory_gb: number | null;
  touch: number | null;
  cookies: boolean | null;
  dnt: string;
  gpc: boolean | null;
}

const INBOX_MAX = 50_000; // hits waiting for the worker; beyond this they are dropped

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const num = (v: unknown, min: number, max: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null);
const int = (v: unknown, min: number, max: number): number | null => {
  const n = num(v, min, max);
  return n === null ? null : Math.round(n);
};
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const dims = (w: unknown, h: unknown): string => {
  const a = int(w, 1, 20_000);
  const b = int(h, 1, 20_000);
  return a && b ? `${a}x${b}` : "";
};

// Builds a hit from the browser's beacon body (untrusted) and the request (trusted).
export function makeHit(body: unknown, req: { ip: string; host: string; userAgent: string; acceptLanguage: string; client: string }): Hit {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const p = str(b.path, 300);
  return {
    hid: randomBytes(12).toString("hex"),
    at: Date.now(),
    ip: req.ip.replace(/^::ffff:/, "").slice(0, 64),
    host: str(req.host, 255).toLowerCase(),
    path: p.startsWith("/") ? p : "/",
    referrer: str(b.referrer, 500),
    user_agent: str(req.userAgent, 500),
    client: req.client,
    session: /^[a-f0-9]{32}$/.test(String(b.session)) ? String(b.session) : "",
    language: str(b.language, 35) || str(req.acceptLanguage, 200).split(",")[0].split(";")[0].trim().slice(0, 35),
    languages: Array.isArray(b.languages) ? b.languages.slice(0, 8).map((l) => str(l, 35)).filter(Boolean).join(",") : "",
    timezone: str(b.timezone, 64),
    screen: dims(b.screen_w, b.screen_h),
    viewport: dims(b.viewport_w, b.viewport_h),
    dpr: num(b.dpr, 0.1, 16),
    color_depth: int(b.color_depth, 1, 64),
    platform: str(b.platform, 64),
    cores: int(b.cores, 1, 1024),
    memory_gb: num(b.memory_gb, 0, 4096),
    touch: int(b.touch, 0, 64),
    cookies: bool(b.cookies),
    dnt: str(b.dnt, 12),
    gpc: bool(b.gpc),
  };
}

// Gateway side: queue a hit for the worker. Never throws; traffic logging must not break a page.
export function inboxAdd(db: DB, hit: Hit): boolean {
  try {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM traffic_inbox").get() as { n: number }).n;
    if (n >= INBOX_MAX) return false;
    db.prepare("INSERT INTO traffic_inbox (at, data) VALUES (?, ?)").run(hit.at, JSON.stringify(hit));
    return true;
  } catch (e) {
    log.warn("traffic.inbox_failed", { error: (e as Error).message });
    return false;
  }
}

export function parseUserAgent(ua: string): { browser: string; os: string; device: string } {
  const bot = /bot\b|crawl|spider|slurp|curl\/|wget\/|python-requests|headless|node-fetch|undici|go-http-client|^$/i.test(ua);
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Mac OS X|Macintosh/.test(ua)
            ? "macOS"
            : /Linux|X11/.test(ua)
              ? "Linux"
              : "other";
  const browser = bot
    ? "bot"
    : /Edg(e|A|iOS)?\//.test(ua)
      ? "Edge"
      : /OPR\/|Opera/.test(ua)
        ? "Opera"
        : /SamsungBrowser\//.test(ua)
          ? "Samsung Internet"
          : /Firefox\/|FxiOS\//.test(ua)
            ? "Firefox"
            : /Chrome\/|CriOS\//.test(ua)
              ? "Chrome"
              : /Safari\//.test(ua)
                ? "Safari"
                : "other";
  const device = bot ? "bot" : /iPad|Tablet|Android(?!.*Mobile)/.test(ua) ? "tablet" : /Mobi|iPhone|iPod|Android/.test(ua) ? "mobile" : "desktop";
  return { browser, os, device };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hits (
  hid           VARCHAR PRIMARY KEY,   -- random id given by the gateway (makes re-ingesting a batch harmless)
  ts            TIMESTAMP NOT NULL,    -- UTC
  ip            VARCHAR,
  host          VARCHAR,
  path          VARCHAR,
  referrer      VARCHAR,
  referrer_host VARCHAR,               -- '' for direct visits and same-site navigation
  user_agent    VARCHAR,
  browser       VARCHAR,
  os            VARCHAR,
  device        VARCHAR,               -- desktop | mobile | tablet | bot
  fingerprint   VARCHAR,               -- salted hash of the stable browser properties below
  client        VARCHAR,               -- the gateway's visitor id (salted hash of IP + user agent)
  session       VARCHAR,
  language      VARCHAR,
  languages     VARCHAR,
  timezone      VARCHAR,
  screen        VARCHAR,
  viewport      VARCHAR,
  dpr           DOUBLE,
  color_depth   INTEGER,
  platform      VARCHAR,
  cores         INTEGER,
  memory_gb     DOUBLE,
  touch         INTEGER,
  cookies       BOOLEAN,
  dnt           VARCHAR,
  gpc           BOOLEAN
);`;

const COLUMNS: [name: string, cast: string][] = [
  ["hid", "VARCHAR"],
  ["ts", "TIMESTAMP"],
  ["ip", "VARCHAR"],
  ["host", "VARCHAR"],
  ["path", "VARCHAR"],
  ["referrer", "VARCHAR"],
  ["referrer_host", "VARCHAR"],
  ["user_agent", "VARCHAR"],
  ["browser", "VARCHAR"],
  ["os", "VARCHAR"],
  ["device", "VARCHAR"],
  ["fingerprint", "VARCHAR"],
  ["client", "VARCHAR"],
  ["session", "VARCHAR"],
  ["language", "VARCHAR"],
  ["languages", "VARCHAR"],
  ["timezone", "VARCHAR"],
  ["screen", "VARCHAR"],
  ["viewport", "VARCHAR"],
  ["dpr", "DOUBLE"],
  ["color_depth", "INTEGER"],
  ["platform", "VARCHAR"],
  ["cores", "INTEGER"],
  ["memory_gb", "DOUBLE"],
  ["touch", "INTEGER"],
  ["cookies", "BOOLEAN"],
  ["dnt", "VARCHAR"],
  ["gpc", "BOOLEAN"],
];
const INSERT = `INSERT OR IGNORE INTO hits (${COLUMNS.map(([n]) => n).join(", ")}) VALUES (${COLUMNS.map(([, t], i) => `CAST($${i + 1} AS ${t})`).join(", ")})`;

// What the agents may group and filter by. `sensitive` ones identify a visitor and are
// offered to the operations agent only, whose output never goes to a visitor.
const DIMENSIONS: Record<string, { sql: string; sensitive?: boolean }> = {
  day: { sql: "strftime(ts, '%Y-%m-%d')" },
  hour: { sql: "strftime(ts, '%Y-%m-%d %H:00')" },
  path: { sql: "path" },
  host: { sql: "host" },
  referrer_host: { sql: "referrer_host" },
  browser: { sql: "browser" },
  os: { sql: "os" },
  device: { sql: "device" },
  language: { sql: "language" },
  timezone: { sql: "timezone" },
  screen: { sql: "screen" },
  platform: { sql: "platform" },
  ip: { sql: "ip", sensitive: true },
  user_agent: { sql: "user_agent", sensitive: true },
  fingerprint: { sql: "fingerprint", sensitive: true },
};
export const PUBLIC_DIMENSIONS = Object.keys(DIMENSIONS).filter((d) => !DIMENSIONS[d].sensitive);
export const ALL_DIMENSIONS = Object.keys(DIMENSIONS);

export interface StatsQuery {
  group_by?: string[];
  since_hours?: number;
  filter?: Record<string, string>;
  limit?: number;
}

export class TrafficStore {
  private instance: DuckDBInstance;
  private write: DuckDBConnection;
  private read: DuckDBConnection;
  private salt: string;
  private busy: Promise<unknown> = Promise.resolve();

  private constructor(instance: DuckDBInstance, write: DuckDBConnection, read: DuckDBConnection, salt: string) {
    this.instance = instance;
    this.write = write;
    this.read = read;
    this.salt = salt;
  }

  static async open(dataDir: string, salt: string): Promise<TrafficStore> {
    mkdirSync(dataDir, { recursive: true });
    const instance = await DuckDBInstance.create(path.join(dataDir, "traffic.duckdb"), {
      enable_external_access: "false", // no reading or writing other files, no ATTACH, no extensions
      threads: "2",
      memory_limit: "256MB",
    });
    const write = await instance.connect();
    await write.run(SCHEMA);
    return new TrafficStore(instance, write, await instance.connect(), salt);
  }

  // One writer at a time; a failed step doesn't block the next.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.busy.then(fn, fn);
    this.busy = p.catch(() => {});
    return p;
  }

  private row(h: Hit): (string | null)[] {
    const ua = parseUserAgent(h.user_agent);
    let refHost = "";
    try {
      refHost = h.referrer ? new URL(h.referrer).hostname.toLowerCase() : "";
    } catch {
      /* not a URL */
    }
    if (refHost === h.host.replace(/:\d+$/, "")) refHost = "";
    const fingerprint = createHash("sha256")
      .update([this.salt, h.user_agent, h.languages || h.language, h.timezone, h.screen, h.dpr, h.color_depth, h.platform, h.cores, h.memory_gb, h.touch].join("|"))
      .digest("hex")
      .slice(0, 16);
    const v: Record<string, unknown> = { ...h, ts: new Date(h.at).toISOString().replace("T", " ").replace("Z", ""), referrer_host: refHost, fingerprint, ...ua };
    return COLUMNS.map(([n]) => (v[n] === null || v[n] === undefined ? null : String(v[n])));
  }

  // Move queued hits from ia.sqlite into DuckDB. Returns how many were moved.
  ingest(db: DB): Promise<number> {
    return this.serial(async () => {
      let moved = 0;
      for (;;) {
        const rows = db.prepare("SELECT id, data FROM traffic_inbox ORDER BY id LIMIT 500").all() as { id: number; data: string }[];
        if (!rows.length) return moved;
        await this.write.run("BEGIN");
        try {
          for (const r of rows) {
            let hit: Hit;
            try {
              hit = JSON.parse(r.data);
            } catch {
              continue;
            }
            await this.write.run(INSERT, this.row(hit));
          }
          await this.write.run("COMMIT");
        } catch (e) {
          await this.write.run("ROLLBACK").catch(() => {});
          throw e;
        }
        // Only now forget them: a crash in between re-ingests the batch, and hid makes that a no-op.
        db.prepare("DELETE FROM traffic_inbox WHERE id <= ?").run(rows[rows.length - 1].id);
        moved += rows.length;
        if (rows.length < 500) return moved;
      }
    });
  }

  prune(retainDays: number): Promise<void> {
    return this.serial(async () => {
      await this.write.run(`DELETE FROM hits WHERE ts < now()::TIMESTAMP - INTERVAL ${Math.max(1, Math.floor(retainDays))} DAY`);
    });
  }

  // Aggregates only. `sensitive` unlocks the dimensions that identify a visitor.
  async stats(q: StatsQuery, sensitive: boolean, maxHours: number): Promise<unknown> {
    const allowed = sensitive ? ALL_DIMENSIONS : PUBLIC_DIMENSIONS;
    const group = [...new Set(q.group_by ?? [])];
    for (const d of [...group, ...Object.keys(q.filter ?? {})]) {
      if (!allowed.includes(d)) return { error: `unknown dimension "${d}"; use one of: ${allowed.join(", ")}` };
    }
    const hours = Math.min(maxHours, Math.max(1, Math.floor(q.since_hours ?? 24)));
    const limit = Math.min(200, Math.max(1, Math.floor(q.limit ?? 50)));
    const params: string[] = [];
    const where = [`ts >= now()::TIMESTAMP - INTERVAL ${hours} HOUR`];
    for (const [d, v] of Object.entries(q.filter ?? {})) {
      params.push(String(v).slice(0, 500));
      where.push(`${DIMENSIONS[d].sql} = $${params.length}`);
    }
    const measures = "count(*) AS page_views, count(DISTINCT fingerprint) AS visitors, count(DISTINCT NULLIF(session, '')) AS sessions, count(DISTINCT ip) AS ips";
    const from = `FROM hits WHERE ${where.join(" AND ")}`;
    const numbers = (rows: Record<string, unknown>[]) =>
      rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, ["page_views", "visitors", "sessions", "ips"].includes(k) ? Number(v) : v])));
    const all = async (sql: string) => numbers((await this.read.runAndReadAll(sql, params)).getRowObjectsJson() as Record<string, unknown>[]);
    const totals = (await all(`SELECT ${measures} ${from}`))[0];
    if (!group.length) return { since_hours: hours, totals };
    const cols = group.map((d) => `${DIMENSIONS[d].sql} AS "${d}"`).join(", ");
    const byTime = group[0] === "day" || group[0] === "hour";
    const rows = await all(
      `SELECT ${cols}, ${measures} ${from} GROUP BY ${group.map((_, i) => i + 1).join(", ")} ORDER BY ${byTime ? "1" : "page_views DESC, 1"} LIMIT ${limit}`,
    );
    return { since_hours: hours, totals, group_by: group, rows, truncated: rows.length === limit };
  }

  // What /info shows: totals and the top groups for three windows, from the dimensions
  // that identify nobody. The worker publishes it for the gateway (which can't open DuckDB).
  async summary(): Promise<Record<string, unknown>> {
    type Stats = { totals: Record<string, number>; rows?: Record<string, unknown>[] };
    const out: Record<string, unknown> = {};
    for (const [name, hours] of [["day", 24], ["week", 168], ["month", 720]] as const) {
      const top = async (dim: string) =>
        (((await this.stats({ group_by: [dim], since_hours: hours, limit: 9 }, false, 24 * 400)) as Stats).rows ?? [])
          .filter((r) => r[dim] !== "" && r[dim] !== null)
          .slice(0, 8)
          .map((r) => ({ name: String(r[dim]), page_views: r.page_views, visitors: r.visitors }));
      out[name] = {
        hours,
        totals: ((await this.stats({ since_hours: hours }, false, 24 * 400)) as Stats).totals,
        paths: await top("path"),
        referrers: await top("referrer_host"),
        browsers: await top("browser"),
        systems: await top("os"),
        devices: await top("device"),
      };
    }
    return out;
  }

  close(): void {
    this.read.closeSync();
    this.write.closeSync();
    this.instance.closeSync();
  }
}
