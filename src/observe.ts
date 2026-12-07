import { readFileSync } from "node:fs";
import os from "node:os";
import dgram from "node:dgram";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import type { DB } from "./db.ts";
import type { EdgeStats } from "./edge.ts";
import { log } from "./log.ts";
import { depth } from "./queue.ts";
import { AccessTracker } from "./access.ts";

// Observability for the whole request path, aggregated in the gateway into a
// one-second time series, stored in its own SQLite file (obs.sqlite):
//   obs_seconds  every second, 2 h   (the last hour is also kept in memory)
//   obs_minutes  per minute, 30 days
//   obs_hours    per hour, 400 days
// so the dashboard and /info survive restarts and reach back a year.
// No agents, sidecars or log files:
//
//   nginx  -- one JSON line per request over loopback UDP (syslog) -->  here
//          -- stub_status (connections) polled every second
//   gateway-- each answer it gives (tier, latency, status)
//   worker -- finished jobs read from the jobs table (cost, tokens, per model)
//
// Served as /_ia/obs/series (JSON), /_ia/obs/stream (server-sent events, one
// point a second), /_ia/obs/prometheus and the dashboard at /_ia/dash.

// Where a request was answered, cheapest first.
// reflex: turned away by a reflex the agent learned (src/reflex.ts), without a model run.
export const TIERS = ["edge", "static", "gateway", "bff", "cache", "handler", "reflex", "coalesced", "agent", "pending", "poll", "limited", "blocked", "shed", "error"] as const;
export type Tier = (typeof TIERS)[number];
const ORIGIN_TIERS = new Set<Tier>(["gateway", "cache", "handler", "reflex", "coalesced", "agent", "pending", "blocked", "shed", "error"]);

// Latency histogram bucket upper bounds, ms (Prometheus-style, cumulative on export).
export const BUCKETS = [0.5, 1, 2, 3, 5, 7.5, 10, 15, 25, 50, 75, 100, 150, 250, 500, 750, 1000, 1500, 2500, 5000, 7500, 10000, 15000, 30000, 60000];
const NB = BUCKETS.length + 1; // + overflow

type Hist = number[];
const newHist = (): Hist => new Array(NB).fill(0);
function observeHist(h: Hist, ms: number): void {
  let i = 0;
  while (i < BUCKETS.length && ms > BUCKETS[i]) i++;
  h[i]++;
}
function mergeHist(into: Hist, h: Hist | undefined): void {
  if (h) for (let i = 0; i < NB; i++) into[i] += h[i] ?? 0;
}
export function quantile(h: Hist | undefined, q: number): number | null {
  if (!h) return null;
  const n = h.reduce((a, b) => a + b, 0);
  if (!n) return null;
  let target = q * n;
  for (let i = 0; i < NB; i++) {
    if (target <= h[i]) {
      const lo = i === 0 ? 0 : BUCKETS[i - 1];
      const hi = i < BUCKETS.length ? BUCKETS[i] : BUCKETS[BUCKETS.length - 1] * 2;
      return lo + (hi - lo) * (h[i] ? target / h[i] : 0);
    }
    target -= h[i];
  }
  return BUCKETS[BUCKETS.length - 1];
}

export interface Point {
  t: number; // second (or minute) start, ms
  span: number; // seconds this point covers
  req: Partial<Record<Tier, number>>;
  lat: Partial<Record<Tier, Hist>>;
  status: { "2xx": number; "3xx": number; "4xx": number; "5xx": number };
  bytes: number;
  routes: Record<string, { n: number; edge: number; ms: number }>;
  nginx: { active: number; reading: number; writing: number; waiting: number; requests: number } | null;
  queue: { queued: number; running: number; concurrency: number } | null;
  agent: {
    runs: number;
    failed: number;
    cost: number;
    tokens_in: number;
    tokens_out: number;
    turns: number;
    warm: number;
    run: Hist;
    wait: Hist;
    by_model: Record<string, number>; // cost per model, including advisor and fallback models
  };
  proc: { gw_rss: number; gw_cpu: number; wk_rss: number | null; wk_alive: boolean } | null;
  // The machine itself: CPU busy share across all cores (cpu = average over the point,
  // cpu_peak = the busiest second in it), memory in use (total minus what Linux reports
  // as available), 1-minute load. Absent on points recorded before this was added.
  host?: { cpu: number; cpu_peak: number; mem_used_mb: number; mem_total_mb: number; load1: number; cores: number } | null;
  edge: { synced: boolean; pushes: number; epoch: number; routes: number } | null;
}

function emptyPoint(t: number, span = 1): Point {
  return {
    t,
    span,
    req: {},
    lat: {},
    status: { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 },
    bytes: 0,
    routes: {},
    nginx: null,
    queue: null,
    agent: { runs: 0, failed: 0, cost: 0, tokens_in: 0, tokens_out: 0, turns: 0, warm: 0, run: newHist(), wait: newHist(), by_model: {} },
    proc: null,
    edge: null,
  };
}

// Sum counters and histograms; gauges keep the last value (or max for queue/connections).
export function mergePoints(points: Point[], t: number): Point {
  const out = emptyPoint(t, points.reduce((a, p) => a + p.span, 0) || 1);
  for (const p of points) {
    for (const [k, v] of Object.entries(p.req)) out.req[k as Tier] = (out.req[k as Tier] ?? 0) + (v ?? 0);
    for (const [k, h] of Object.entries(p.lat)) mergeHist((out.lat[k as Tier] ??= newHist()), h);
    for (const k of Object.keys(out.status) as (keyof Point["status"])[]) out.status[k] += p.status[k];
    out.bytes += p.bytes;
    for (const [r, v] of Object.entries(p.routes)) {
      const o = (out.routes[r] ??= { n: 0, edge: 0, ms: 0 });
      o.n += v.n;
      o.edge += v.edge;
      o.ms += v.ms;
    }
    if (p.nginx) {
      const o = out.nginx ?? { active: 0, reading: 0, writing: 0, waiting: 0, requests: 0 };
      out.nginx = {
        active: Math.max(o.active, p.nginx.active),
        reading: Math.max(o.reading, p.nginx.reading),
        writing: Math.max(o.writing, p.nginx.writing),
        waiting: Math.max(o.waiting, p.nginx.waiting),
        requests: o.requests + p.nginx.requests,
      };
    }
    if (p.queue) {
      const o = out.queue ?? { queued: 0, running: 0, concurrency: 0 };
      out.queue = { queued: Math.max(o.queued, p.queue.queued), running: Math.max(o.running, p.queue.running), concurrency: p.queue.concurrency };
    }
    const a = out.agent, b = p.agent;
    a.runs += b.runs;
    a.failed += b.failed;
    a.cost += b.cost;
    a.tokens_in += b.tokens_in;
    a.tokens_out += b.tokens_out;
    a.turns += b.turns;
    a.warm += b.warm;
    mergeHist(a.run, b.run);
    mergeHist(a.wait, b.wait);
    for (const [m, c] of Object.entries(b.by_model)) a.by_model[m] = (a.by_model[m] ?? 0) + c;
    if (p.proc) out.proc = p.proc;
    if (p.host) {
      const o = out.host as (NonNullable<Point["host"]> & { _n?: number }) | null | undefined;
      const n = (o?._n ?? 0) + 1;
      out.host = { ...p.host, cpu: ((o?.cpu ?? 0) * (n - 1) + p.host.cpu) / n, cpu_peak: Math.max(o?.cpu_peak ?? 0, p.host.cpu_peak) };
      Object.defineProperty(out.host, "_n", { value: n, enumerable: false });
    }
    if (p.edge) out.edge = p.edge;
  }
  return out;
}

// Busy and total CPU time summed over every core, in ms since boot.
function hostCpuTimes(): { busy: number; total: number } {
  let busy = 0, total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    busy += t.user + t.nice + t.sys + t.irq;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { busy, total };
}

// Memory in use the way `free` reports it: total minus MemAvailable (page cache that
// can be dropped is not "used"). Falls back to os.freemem() where /proc isn't there.
function hostMemoryMb(): { used: number; total: number } {
  const total = os.totalmem() / 1048576;
  try {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
    if (m) return { used: Math.round(total - Number(m[1]) / 1024), total: Math.round(total) };
  } catch {
    /* not Linux */
  }
  return { used: Math.round(total - os.freemem() / 1048576), total: Math.round(total) };
}

const MAX_ROUTES_PER_POINT = 40;
const RING = 3600; // seconds kept in memory
const KEEP_SECONDS_MS = 2 * 3600_000;
const KEEP_MINUTES_MS = 30 * 86_400_000;
const KEEP_HOURS_MS = 400 * 86_400_000;

export class Observer {
  private db: DB;
  private cfg: Config;
  private edgeStats: () => EdgeStats;
  private ring: Point[] = [];
  private cur: Point;
  private nginxSeenAt = 0;
  private lastNginxRequests: number | null = null;
  private jobsWatermark = Date.now() - 1000;
  private cpu = process.cpuUsage();
  private hostCpu = hostCpuTimes();
  private cpuAt = Date.now();
  private subscribers = new Set<(p: Point) => void>();
  private timers: NodeJS.Timeout[] = [];
  private udp: dgram.Socket | null = null;
  private pendingActivity: unknown[][] = [];
  private activityBudget = 0;
  // cumulative since start, for Prometheus
  readonly totals = { req: {} as Partial<Record<Tier, number>>, lat: {} as Partial<Record<Tier, Hist>>, status: { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 }, agent_runs: 0, agent_failed: 0, agent_cost: 0, cost_by_model: {} as Record<string, number>, tokens_in: 0, tokens_out: 0 };
  private minuteBuf: Point[] = [];
  private secondBuf: Point[] = [];
  private stubBusy = false;
  readonly store: DatabaseSync; // obs.sqlite
  readonly access: AccessTracker;
  // Maps a request to a bounded label (the app's route pattern), so scanners
  // hitting random paths can't blow up the per-route stats. Set by the gateway.
  routeLabel: (method: string, path: string) => string = (m, p) => `${m} ${p}`;

  constructor(db: DB, cfg: Config, edgeStats: () => EdgeStats) {
    this.db = db;
    this.cfg = cfg;
    this.edgeStats = edgeStats;
    this.access = new AccessTracker(cfg.clientSalt);
    this.cur = emptyPoint(this.second());
    this.store = new DatabaseSync(path.join(cfg.dataDir, "obs.sqlite"));
    this.store.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS obs_seconds (t INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS obs_minutes (t INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS obs_hours   (t INTEGER PRIMARY KEY, data TEXT NOT NULL);
    `);
    this.importLegacy();
    this.backfillHours();
    // Resume the live view where the last process left off.
    const rows = this.store.prepare("SELECT data FROM obs_seconds WHERE t >= ? ORDER BY t").all(Date.now() - RING * 1000) as { data: string }[];
    this.ring = rows.map((r) => JSON.parse(r.data) as Point);
  }

  // Complete hours that have minutes but no hourly rollup yet (imports, downtime across an hour mark).
  private backfillHours(): void {
    try {
      const current = Date.now() - (Date.now() % 3600_000);
      const hours = this.store
        .prepare("SELECT DISTINCT (t / 3600000) * 3600000 AS h FROM obs_minutes WHERE t < ? AND (t / 3600000) * 3600000 NOT IN (SELECT t FROM obs_hours)")
        .all(current) as { h: number }[];
      for (const { h } of hours) this.rollupHour(h);
    } catch (e) {
      log.warn("obs.backfill_failed", { error: (e as Error).message });
    }
  }

  // Older versions kept per-minute rollups in ia.sqlite.
  private importLegacy(): void {
    try {
      if ((this.store.prepare("SELECT COUNT(*) AS n FROM obs_minutes").get() as { n: number }).n) return;
      const has = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'obs_minutes'").get();
      if (!has) return;
      const rows = this.db.prepare("SELECT t, data FROM obs_minutes").all() as { t: number; data: string }[];
      const ins = this.store.prepare("INSERT OR IGNORE INTO obs_minutes (t, data) VALUES (?, ?)");
      this.store.exec("BEGIN");
      for (const r of rows) ins.run(r.t, r.data);
      this.store.exec("COMMIT");
      if (rows.length) log.info("obs.imported_minutes", { rows: rows.length });
    } catch (e) {
      log.warn("obs.import_failed", { error: (e as Error).message });
    }
  }

  private second(t = Date.now()): number {
    return t - (t % 1000);
  }

  get nginxConnected(): boolean {
    return Date.now() - this.nginxSeenAt < 5000;
  }

  start(): void {
    if (this.cfg.obsUdpPort > 0) {
      this.udp = dgram.createSocket({ type: "udp4", recvBufferSize: 8 * 1024 * 1024 });
      this.udp.on("message", (msg) => this.onNginxLine(msg));
      this.udp.on("error", (e) => log.warn("obs.udp_error", { error: e.message }));
      this.udp.bind(this.cfg.obsUdpPort, "127.0.0.1");
    }
    // Align ticks to wall-clock seconds.
    const tick = () => {
      this.tick();
      this.timers[0] = setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
    };
    this.timers.push(setTimeout(tick, 1000 - (Date.now() % 1000) + 5));
    this.timers.push(setInterval(() => this.flushActivity(), 250));
    this.timers.push(setInterval(() => this.access.sweep(), 30_000));
    this.timers.push(setInterval(() => this.prune(), 10 * 60_000));
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.udp?.close();
    this.flushSeconds();
  }

  private flushSeconds(): void {
    if (!this.secondBuf.length) return;
    const pts = this.secondBuf;
    this.secondBuf = [];
    try {
      const ins = this.store.prepare("INSERT OR REPLACE INTO obs_seconds (t, data) VALUES (?, ?)");
      this.store.exec("BEGIN");
      for (const p of pts) ins.run(p.t, JSON.stringify(p));
      this.store.exec("COMMIT");
    } catch (e) {
      try {
        this.store.exec("ROLLBACK");
      } catch {}
      log.warn("obs.persist_failed", { error: (e as Error).message });
    }
  }

  private prune(): void {
    const now = Date.now();
    try {
      this.store.prepare("DELETE FROM obs_seconds WHERE t < ?").run(now - KEEP_SECONDS_MS);
      this.store.prepare("DELETE FROM obs_minutes WHERE t < ?").run(now - KEEP_MINUTES_MS);
      this.store.prepare("DELETE FROM obs_hours WHERE t < ?").run(now - KEEP_HOURS_MS);
    } catch (e) {
      log.warn("obs.prune_failed", { error: (e as Error).message });
    }
  }

  // Database sizes and row counts, for the dashboard.
  storageStats() {
    const n = (t: string) => (this.store.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    return { seconds: n("obs_seconds"), minutes: n("obs_minutes"), hours: n("obs_hours") };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  subscribe(fn: (p: Point) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  // ---- inputs ----

  private count(tier: Tier, ms: number | null, route?: string, edgeHit = false): void {
    const p = this.cur;
    p.req[tier] = (p.req[tier] ?? 0) + 1;
    this.totals.req[tier] = (this.totals.req[tier] ?? 0) + 1;
    if (ms !== null && Number.isFinite(ms)) {
      observeHist((p.lat[tier] ??= newHist()), ms);
      observeHist((this.totals.lat[tier] ??= newHist()), ms);
    }
    if (route) {
      let r = p.routes[route];
      if (!r) {
        if (Object.keys(p.routes).length >= MAX_ROUTES_PER_POINT) route = "(other)";
        r = p.routes[route] ??= { n: 0, edge: 0, ms: 0 };
      }
      r.n++;
      if (edgeHit) r.edge++;
      if (ms !== null && Number.isFinite(ms)) r.ms += ms;
    }
  }

  private statusClass(status: number): void {
    const k = status >= 500 ? "5xx" : status >= 400 ? "4xx" : status >= 300 ? "3xx" : "2xx";
    this.cur.status[k]++;
    this.totals.status[k]++;
  }

  // Every answer the gateway itself gives. With nginx in front, nginx's log
  // provides status codes and edge tiers, so only the origin tier is counted here.
  origin(tier: Tier, ms: number, status: number, method: string, path: string, ip = "", ua = ""): void {
    if (!ORIGIN_TIERS.has(tier)) return;
    this.count(tier, ms, this.routeLabel(method, path));
    if (!this.nginxConnected) {
      this.statusClass(status);
      // no nginx in front (local dev): access patterns come from the gateway itself
      this.access.record(ip, ua, method, path, status, false, false);
    }
  }

  private onNginxLine(msg: Buffer): void {
    const s = msg.toString("utf8");
    const i = s.indexOf("{");
    if (i < 0) return;
    let e: { t: number; m: string; u: string; s: number; rt: number; cs: string; b: number; p: string; rl: string; sid: string; ip?: string; ua?: string };
    try {
      e = JSON.parse(s.slice(i));
    } catch {
      return;
    }
    this.nginxSeenAt = Date.now();
    const ms = Math.round((e.rt ?? 0) * 1000 * 10) / 10;
    this.statusClass(e.s);
    this.cur.bytes += e.b || 0;
    const route = e.u.startsWith("/api/") ? this.routeLabel(e.m, e.u) : `${e.m} ${e.u}`;
    const hit = e.cs === "HIT" || e.cs === "STALE" || e.cs === "UPDATING" || e.cs === "REVALIDATED";
    if (!e.u.startsWith("/_ia/") && e.u !== "/healthz")
      this.access.record(e.ip ?? "", e.ua ?? "", e.m, e.u, e.s, hit, e.rl === "REJECTED" || (e.s === 429 && !e.p), Math.round(e.t * 1000));
    if (e.u.startsWith("/api/")) {
      if (hit) {
        this.count("edge", ms, route, true);
        this.edgeActivity(e, ms);
      } else if (e.rl === "REJECTED" || (e.s === 429 && !e.p)) this.count("limited", ms, route);
      else if (e.s >= 500 && !e.p) this.count("error", ms, route);
      // anything else reached the gateway, which counted its own tier
    } else if (e.u.startsWith("/_ia/jobs/")) this.count("poll", ms);
    else if (!e.u.startsWith("/_ia/") && e.u !== "/healthz") this.count("static", ms);
  }

  // Edge hits never reach the gateway, so they'd be missing from a visitor's
  // Activity panel; record them from the log line (bounded, batched).
  private hostStats(): NonNullable<Point["host"]> {
    const now = hostCpuTimes();
    const dt = now.total - this.hostCpu.total;
    const cpu = dt > 0 ? Math.round(((now.busy - this.hostCpu.busy) / dt) * 1000) / 10 : 0;
    this.hostCpu = now;
    const mem = hostMemoryMb();
    return { cpu, cpu_peak: cpu, mem_used_mb: mem.used, mem_total_mb: mem.total, load1: Math.round(os.loadavg()[0] * 100) / 100, cores: os.cpus().length };
  }

  private edgeActivity(e: { t: number; m: string; u: string; s: number; sid: string; ip?: string; ua?: string }, ms: number): void {
    if (!/^[a-f0-9]{32}$/.test(e.sid || "")) return;
    if (this.activityBudget >= 100) return; // per 250 ms flush
    this.activityBudget++;
    this.pendingActivity.push([e.sid, Math.round(e.t * 1000), e.m, e.u, "edge", e.s, Math.round(ms), e.ip ?? null, (e.ua ?? "").slice(0, 500) || null]);
  }

  private flushActivity(): void {
    this.activityBudget = 0;
    if (!this.pendingActivity.length) return;
    const rows = this.pendingActivity;
    this.pendingActivity = [];
    try {
      const st = this.db.prepare("INSERT INTO activity (session, at, method, path, handled_by, status, ms, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      this.db.exec("BEGIN");
      for (const r of rows) st.run(...(r as (string | number)[]));
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      log.warn("obs.activity_failed", { error: (e as Error).message });
    }
  }

  // ---- once a second ----

  private tick(): void {
    const p = this.cur;
    this.cur = emptyPoint(this.second());
    try {
      this.sample(p);
    } catch (e) {
      log.warn("obs.sample_failed", { error: (e as Error).message });
    }
    this.ring.push(p);
    if (this.ring.length > RING) this.ring.splice(0, this.ring.length - RING);
    this.minuteBuf.push(p);
    this.secondBuf.push(p);
    if (this.secondBuf.length >= 5) this.flushSeconds();
    if (this.minuteBuf.length && new Date(this.cur.t).getUTCSeconds() === 0) this.rollupMinute();
    for (const fn of this.subscribers) {
      try {
        fn(p);
      } catch {}
    }
    void this.pollNginx(); // fills the next point
  }

  private sample(p: Point): void {
    // queue + worker
    const d = depth(this.db);
    const hb = this.db.prepare("SELECT at, data FROM heartbeats WHERE name = 'worker'").get() as { at: number; data: string } | undefined;
    const hbData = hb ? (JSON.parse(hb.data) as { rss_mb?: number; knobs?: { concurrency?: number } }) : null;
    p.queue = { queued: d.queued, running: d.running, concurrency: hbData?.knobs?.concurrency ?? 0 };

    // jobs finished since last time (upper bound slightly behind now: no row is missed)
    const upTo = Date.now() - 100;
    const rows = this.db
      .prepare(
        `SELECT state, created_at, started_at, finished_at, warm, turns, cost_usd, input_tokens, output_tokens, cache_read_tokens, model, model_usage
         FROM jobs WHERE finished_at > ? AND finished_at <= ?`,
      )
      .all(this.jobsWatermark, upTo) as {
      state: string;
      created_at: number;
      started_at: number | null;
      finished_at: number;
      warm: number | null;
      turns: number | null;
      cost_usd: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      model: string | null;
      model_usage: string | null;
    }[];
    this.jobsWatermark = upTo;
    const a = p.agent;
    for (const r of rows) {
      if (r.started_at === null && r.cost_usd === null) continue; // never ran (e.g. gave up in queue)
      a.runs++;
      if (r.state === "failed") a.failed++;
      a.cost += r.cost_usd ?? 0;
      a.turns += r.turns ?? 0;
      if (r.warm) a.warm++;
      a.tokens_in += (r.input_tokens ?? 0) + (r.cache_read_tokens ?? 0);
      a.tokens_out += r.output_tokens ?? 0;
      if (r.started_at) {
        observeHist(a.run, r.finished_at - r.started_at);
        observeHist(a.wait, r.started_at - r.created_at);
      }
      let usage: Record<string, { cost_usd: number }> | null = null;
      try {
        usage = r.model_usage ? JSON.parse(r.model_usage) : null;
      } catch {}
      if (usage && Object.keys(usage).length) for (const [m, u] of Object.entries(usage)) a.by_model[m] = (a.by_model[m] ?? 0) + (u.cost_usd ?? 0);
      else if (r.model && r.cost_usd) a.by_model[r.model] = (a.by_model[r.model] ?? 0) + r.cost_usd;
    }
    this.totals.agent_runs += a.runs;
    this.totals.agent_failed += a.failed;
    this.totals.agent_cost += a.cost;
    this.totals.tokens_in += a.tokens_in;
    this.totals.tokens_out += a.tokens_out;
    for (const [m, c] of Object.entries(a.by_model)) this.totals.cost_by_model[m] = (this.totals.cost_by_model[m] ?? 0) + c;

    // processes
    const now = Date.now();
    const cpu = process.cpuUsage(this.cpu);
    const cpuPct = ((cpu.user + cpu.system) / 1000 / Math.max(1, now - this.cpuAt)) * 100;
    this.cpu = process.cpuUsage();
    this.cpuAt = now;
    p.proc = {
      gw_rss: Math.round(process.memoryUsage().rss / 1048576),
      gw_cpu: Math.round(cpuPct * 10) / 10,
      wk_rss: hbData?.rss_mb ?? null,
      wk_alive: !!hb && now - hb.at < 15_000,
    };
    p.host = this.hostStats();
    const es = this.edgeStats();
    p.edge = { synced: es.synced, pushes: es.pushes, epoch: es.epoch, routes: es.routes };
  }

  private async pollNginx(): Promise<void> {
    if (!this.cfg.nginxStatusUrl || this.stubBusy) return;
    this.stubBusy = true;
    try {
      const res = await fetch(this.cfg.nginxStatusUrl, { signal: AbortSignal.timeout(500) });
      const text = await res.text();
      // Active connections: 3 \n server accepts handled requests \n 1 1 5 \n Reading: 0 Writing: 1 Waiting: 2
      const n = text.match(/\d+/g)?.map(Number) ?? [];
      if (res.ok && n.length >= 7) {
        const total = n[3];
        const reqs = this.lastNginxRequests === null ? 0 : Math.max(0, total - this.lastNginxRequests);
        this.lastNginxRequests = total;
        this.cur.nginx = { active: n[0], reading: n[4], writing: n[5], waiting: n[6], requests: reqs };
      }
    } catch {
      /* nginx status not reachable (dev mode): leave null */
    } finally {
      this.stubBusy = false;
    }
  }

  private rollupMinute(): void {
    const pts = this.minuteBuf;
    this.minuteBuf = [];
    const t = pts[0].t - (pts[0].t % 60_000);
    const m = mergePoints(pts, t);
    try {
      // A restart mid-minute leaves a partial row: merge with it instead of overwriting.
      const prev = this.store.prepare("SELECT data FROM obs_minutes WHERE t = ?").get(t) as { data: string } | undefined;
      const merged = prev ? mergePoints([JSON.parse(prev.data) as Point, m], t) : m;
      this.store.prepare("INSERT OR REPLACE INTO obs_minutes (t, data) VALUES (?, ?)").run(t, JSON.stringify(merged));
      if (new Date(t + 60_000).getUTCMinutes() === 0) this.rollupHour(t + 60_000 - 3600_000);
    } catch (e) {
      log.warn("obs.rollup_failed", { error: (e as Error).message });
    }
  }

  private rollupHour(start: number): void {
    const rows = this.store.prepare("SELECT data FROM obs_minutes WHERE t >= ? AND t < ? ORDER BY t").all(start, start + 3600_000) as { data: string }[];
    if (!rows.length) return;
    const h = mergePoints(rows.map((r) => JSON.parse(r.data) as Point), start);
    this.store.prepare("INSERT OR REPLACE INTO obs_hours (t, data) VALUES (?, ?)").run(start, JSON.stringify(h));
  }

  // ---- outputs ----

  // rangeS <= 3600: one point per `step` seconds from memory; longer: per-minute rollups.
  series(rangeS: number, step?: number): { step: number; points: Point[] } {
    const now = Date.now();
    if (rangeS <= RING) {
      const s = Math.max(1, step ?? Math.ceil(rangeS / 300));
      const from = now - rangeS * 1000;
      const src = this.ring.filter((p) => p.t >= from);
      return { step: s, points: s === 1 ? src : groupBy(src, s * 1000) };
    }
    if (rangeS <= KEEP_MINUTES_MS / 1000) {
      const rows = this.store.prepare("SELECT data FROM obs_minutes WHERE t >= ? ORDER BY t").all(now - rangeS * 1000) as { data: string }[];
      const minutes = rows.map((r) => JSON.parse(r.data) as Point);
      if (this.minuteBuf.length) minutes.push(mergePoints(this.minuteBuf, this.minuteBuf[0].t - (this.minuteBuf[0].t % 60_000)));
      const s = Math.max(60, step ?? Math.ceil(rangeS / 300 / 60) * 60);
      return { step: s, points: s === 60 ? minutes : groupBy(minutes, s * 1000) };
    }
    const rows = this.store.prepare("SELECT data FROM obs_hours WHERE t >= ? ORDER BY t").all(now - rangeS * 1000) as { data: string }[];
    const hours = rows.map((r) => JSON.parse(r.data) as Point);
    const s = Math.max(3600, step ?? Math.ceil(rangeS / 300 / 3600) * 3600);
    return { step: s, points: s === 3600 ? hours : groupBy(hours, s * 1000) };
  }

  prometheus(): string {
    const L: string[] = [];
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
    const head = (name: string, type: string, help: string) => L.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    head("ia_requests_total", "counter", "Requests by where they were answered (edge, static, gateway, cache, handler, reflex, coalesced, agent, ...).");
    for (const t of TIERS) L.push(`ia_requests_total{tier="${t}"} ${this.totals.req[t] ?? 0}`);
    head("ia_responses_total", "counter", "Responses by status class.");
    for (const [k, v] of Object.entries(this.totals.status)) L.push(`ia_responses_total{class="${k}"} ${v}`);
    head("ia_request_duration_ms", "histogram", "Request latency by tier, milliseconds.");
    for (const t of TIERS) {
      const h = this.totals.lat[t];
      if (!h) continue;
      let cum = 0;
      BUCKETS.forEach((b, i) => L.push(`ia_request_duration_ms_bucket{tier="${t}",le="${b}"} ${(cum += h[i])}`));
      cum += h[NB - 1];
      L.push(`ia_request_duration_ms_bucket{tier="${t}",le="+Inf"} ${cum}`, `ia_request_duration_ms_count{tier="${t}"} ${cum}`);
    }
    head("ia_agent_runs_total", "counter", "Agent runs finished.");
    L.push(`ia_agent_runs_total ${this.totals.agent_runs}`);
    head("ia_agent_failures_total", "counter", "Agent runs that failed.");
    L.push(`ia_agent_failures_total ${this.totals.agent_failed}`);
    head("ia_model_cost_usd_total", "counter", "Estimated model spend by model (main, advisor, fallback).");
    for (const [m, c] of Object.entries(this.totals.cost_by_model)) L.push(`ia_model_cost_usd_total{model="${esc(m)}"} ${c.toFixed(6)}`);
    head("ia_model_tokens_total", "counter", "Model tokens.");
    L.push(`ia_model_tokens_total{direction="in"} ${this.totals.tokens_in}`, `ia_model_tokens_total{direction="out"} ${this.totals.tokens_out}`);
    const last = this.ring[this.ring.length - 1];
    if (last?.queue) {
      head("ia_queue_jobs", "gauge", "Jobs queued / running.");
      L.push(`ia_queue_jobs{state="queued"} ${last.queue.queued}`, `ia_queue_jobs{state="running"} ${last.queue.running}`);
      head("ia_agent_concurrency", "gauge", "Agent slots (concurrency knob).");
      L.push(`ia_agent_concurrency ${last.queue.concurrency}`);
    }
    if (last?.nginx) {
      head("ia_nginx_connections", "gauge", "nginx connections by state.");
      for (const k of ["active", "reading", "writing", "waiting"] as const) L.push(`ia_nginx_connections{state="${k}"} ${last.nginx[k]}`);
    }
    if (last?.edge) {
      head("ia_edge_synced", "gauge", "1 when nginx holds the current state epochs (coherent edge cache on).");
      L.push(`ia_edge_synced ${last.edge.synced ? 1 : 0}`);
    }
    if (last?.proc) {
      head("ia_process_rss_mb", "gauge", "Resident memory, MB.");
      L.push(`ia_process_rss_mb{process="gateway"} ${last.proc.gw_rss}`);
      if (last.proc.wk_rss !== null) L.push(`ia_process_rss_mb{process="worker"} ${last.proc.wk_rss}`);
      head("ia_worker_up", "gauge", "Worker heartbeat fresh.");
      L.push(`ia_worker_up ${last.proc.wk_alive ? 1 : 0}`);
    }
    return L.join("\n") + "\n";
  }
}

function groupBy(points: Point[], ms: number): Point[] {
  const out: Point[] = [];
  let bucket: Point[] = [];
  let start = -1;
  for (const p of points) {
    const b = p.t - (p.t % ms);
    if (b !== start && bucket.length) {
      out.push(mergePoints(bucket, start));
      bucket = [];
    }
    start = b;
    bucket.push(p);
  }
  if (bucket.length) out.push(mergePoints(bucket, start));
  return out;
}
