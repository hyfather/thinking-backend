import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { AppConfig, BudgetConfig } from "./config.ts";
import { type DB, event, heartbeat } from "./db.ts";
import { log } from "./log.ts";

// The thinking budget: how much model time defending this app is worth, in dollars.
//
// The essay behind this repo says to continuously spend tokens to defend the product, and
// that how much intelligence sits at the core of the loop is set by the value of the app it
// guards. Alert levels (src/threat.ts) decide when to spend more; this decides how much, and
// who gets to make the site spend it. site/models.json "budget":
//
//   usd_per_day           every agent run (requests and the ops agent), per calendar day, UTC
//   usd_per_hour          the same over the last 60 minutes, so a burst can't spend the day
//   visitor_usd_per_hour  one visitor: the salted hash of IP + user agent the platform uses
//   address_usd_per_hour  every visitor behind one address (IPv6: its /64), so a new user
//                         agent doesn't buy a new allowance
//   flagged_usd_per_hour  a visitor whose own traffic looks wrong (the flags that already put
//                         them an alert level up): less money on a pricier model, so far fewer
//                         requests. A rate limit in dollars, tighter for the clients that look wrong.
//   tight_pct             from this share of a site cap on, a raised alert level reaches only
//                         the visitors who earned it; everyone else is back on the calm model
//
// The gateway checks the budget before it queues anything for the model: past a visitor's or
// an address's allowance the request gets 429, past a site cap 503, each with Retry-After and
// a plain explanation. Only what a model already answered carries on: the caches, a reflex it
// taught, a promoted handler. Everything else is a run, a lookup or a login as much as a write. Joining a run already in flight, or retrying a write with the same
// Idempotency-Key, costs nothing and is never refused.
//
// The worker writes every attempt's bill to the spend ledger: retries, runs that lost a
// write conflict, decoys, the ops agent. A run cut off without a bill (timed out, crashed
// mid-way) is charged the recent average for its model and marked as estimated. Admission
// also counts the runs still in flight, each at the typical price of its alert level, so a
// burst of parallel requests can't overshoot a cap by more than that guess is off.
//
// The ops agent sees the budget and can tighten every visitor's allowance with the
// visitor_budget_pct knob (5..100% of what models.json says), never loosen it past 100.
// Only the owner can change the caps.

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const DEFAULT_ESTIMATE_USD = 0.005; // what a run is assumed to cost before there is any history
export const MIN_PCT = 5;
const MINUTE = 60_000;

export type BudgetState = "ok" | "tight" | "out";
export type Scope = "site" | "visitor" | "address";
export const STATES: BudgetState[] = ["ok", "tight", "out"];

// ---------- addresses ----------

// An IPv4 address as it is; an IPv6 address by its first 64 bits, since one machine usually
// has a whole /64 to itself and could otherwise take a new allowance with every request.
export function addrOf(ip: string): string {
  let a = String(ip ?? "").trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped) a = mapped[1];
  if (isIP(a) !== 6) return a.toLowerCase();
  return v6Groups(a).slice(0, 4).join(":") + "::/64";
}

function v6Groups(a: string): string[] {
  let s = a.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s); // ::ffff:1.2.3.4 and friends
  if (v4) {
    const [b1, b2, b3, b4] = v4.slice(1).map(Number);
    s = s.slice(0, v4.index) + ((b1 << 8) | b2).toString(16) + ":" + ((b3 << 8) | b4).toString(16);
  }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(Math.max(0, 8 - h.length - t.length)).fill("0");
  return [...h, ...fill, ...t].map((g) => (parseInt(g || "0", 16) || 0).toString(16));
}

// What the budget keys an address by: salted and hashed like every other visitor id.
export function addrKey(salt: string, ip: string): string {
  return createHash("sha256").update(`${salt}|addr|${addrOf(ip)}`).digest("hex").slice(0, 16);
}

// ---------- the ledger ----------

export interface Charge {
  job_id: string;
  kind: "http" | "ops";
  client: string;
  addr: string;
  flagged: boolean;
  level: string;
  model: string | null;
  usd: number;
  estimated: boolean;
  at?: number;
}

export function recordSpend(db: DB, c: Charge): void {
  if (!(c.usd > 0) || !Number.isFinite(c.usd)) return;
  db.prepare("INSERT INTO spend (at, job_id, kind, client, addr, flagged, level, model, usd, estimated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    c.at ?? Date.now(),
    c.job_id,
    c.kind,
    c.client,
    c.addr,
    c.flagged ? 1 : 0,
    c.level,
    c.model,
    c.usd,
    c.estimated ? 1 : 0,
  );
}

// What a run costs, going by the last 50 that were billed: on this model when it has any,
// else any request run, else a default.
export function estimateUsd(db: DB, model?: string | null): number {
  const avg = (sql: string, ...a: string[]) => (db.prepare(sql).get(...a) as { v: number | null }).v;
  const byModel = model ? avg("SELECT AVG(usd) AS v FROM (SELECT usd FROM spend WHERE estimated = 0 AND model = ? ORDER BY id DESC LIMIT 50)", model) : null;
  return byModel ?? avg("SELECT AVG(usd) AS v FROM (SELECT usd FROM spend WHERE estimated = 0 AND kind = 'http' ORDER BY id DESC LIMIT 50)") ?? DEFAULT_ESTIMATE_USD;
}

// Midnight UTC of the day `t` falls in: the daily cap counts calendar days, like the bill.
export const dayStart = (t: number) => t - (t % DAY_MS);

// When enough of a window's spend will have aged out for `need` more to fit under `cap`.
// `rows` are the window's charges, oldest first; each leaves the window `windowMs` after it.
export function freesAt(rows: { at: number; usd: number }[], spent: number, need: number, cap: number, windowMs: number, now: number): number {
  let left = spent;
  if (left + need <= cap) return now;
  for (const r of rows) {
    left -= r.usd;
    if (left + need <= cap + 1e-12) return Math.max(now, r.at + windowMs);
  }
  return now + windowMs; // asks for more than the whole allowance: wait out the window
}

// ---------- admission ----------

export type Verdict =
  | { ok: true }
  | { ok: false; scope: Scope; window: "hour" | "day"; status: 429 | 503; retry_after_s: number; message: string };

const OK: Verdict = { ok: true };

const inMinutes = (s: number) => (s < 90 ? `${Math.max(1, Math.round(s))} seconds` : s < 5400 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`);
const dollars = (v: number) => "$" + (v < 1 ? v.toFixed(2) : v % 1 ? v.toFixed(2) : String(v));

export function refusal(scope: Scope, window: "hour" | "day", retryS: number, cap: number | null): Verdict {
  const s = Math.max(1, Math.ceil(retryS));
  const why = "Every answer here is written by an AI model, and every one costs money.";
  const message =
    scope === "site"
      ? window === "day"
        ? `The backend has spent today's thinking budget${cap ? ` (${dollars(cap)})` : ""}. ${why} It stops here instead of running up a bill, and starts again at midnight UTC, in ${inMinutes(s)}.`
        : `The backend has spent this hour's thinking budget${cap ? ` (${dollars(cap)})` : ""}. ${why} Try again in ${inMinutes(s)}.`
      : scope === "address"
        ? `Everyone at your address together has had their share of the model's time for now. ${why} Try again in ${inMinutes(s)}.`
        : `You've had your share of the model's time for now. ${why} Try again in ${inMinutes(s)}.`;
  return { ok: false, scope, window, status: scope === "site" ? 503 : 429, retry_after_s: s, message };
}

// ---------- the monitor (in the gateway) ----------

interface Bucket {
  requests: number; // request runs for visitors in good standing
  flagged: number; // request runs for visitors whose traffic looked wrong
  ops: number; // the ops agent
  estimated: number; // the part of the above that is a guess
  runs: number;
}
const emptyBucket = (): Bucket => ({ requests: 0, flagged: 0, ops: 0, estimated: 0, runs: 0 });
const total = (b: Bucket) => b.requests + b.flagged + b.ops;

export interface Published {
  at: number;
  enabled: boolean;
  state: BudgetState;
  since: number;
  caps: BudgetConfig | null;
  pct: number; // visitor_budget_pct, applied to the per-visitor allowances
  day: { spent: number; start: number; resets_at: number };
  hour: { spent: number };
  out_until: number | null; // when a new agent run can start again, while out
  out_scope: "day" | "hour" | null;
  estimate: { calm: number; elevated: number; attack: number; any: number }; // a typical request run, by alert level
  estimate_n: { calm: number; elevated: number; attack: number }; // how many recent bills each is from (0: borrowed from a calmer level)
}

// The gateway keeps the site's totals in per-minute buckets, read incrementally from the
// ledger every 2 seconds (the worker is the only writer), and publishes them for the worker
// and the ops agent. Per-visitor and per-address sums are read per request from the ledger.
export class BudgetMonitor {
  private db: DB;
  private app: () => AppConfig;
  private pct: () => number;
  private buckets = new Map<number, Bucket>(); // minute -> spend
  private lastId = 0;
  private last: Published;
  private estimates = { calm: DEFAULT_ESTIMATE_USD, elevated: DEFAULT_ESTIMATE_USD, attack: DEFAULT_ESTIMATE_USD, any: DEFAULT_ESTIMATE_USD };
  private estimateN = { calm: 0, elevated: 0, attack: 0 };
  private escalate: (subject: string, body: string) => void;
  private siteLevel: () => string;
  private toldAt = 0; // when the owner was last told the budget ran out

  constructor(
    db: DB,
    app: () => AppConfig,
    pct: () => number,
    opts: { now?: number; escalate?: (subject: string, body: string) => void; level?: () => string } = {},
  ) {
    this.db = db;
    this.app = app;
    this.pct = pct;
    this.escalate = opts.escalate ?? (() => {});
    this.siteLevel = opts.level ?? (() => "calm");
    const t = opts.now ?? Date.now();
    // A restart keeps the state it was in (and doesn't announce it again).
    const prev = readBudget(db);
    this.last = prev && t - prev.at < 10 * MINUTE ? prev : { ...emptyPublished(t), state: "ok", since: t };
  }

  get current(): Published {
    return this.last;
  }

  // Low on money: a raised alert level goes only to the visitors who earned it.
  get tight(): boolean {
    return this.last.state !== "ok";
  }

  private load(now: number): void {
    const rows = this.db
      .prepare("SELECT id, at, kind, flagged, usd, estimated FROM spend WHERE id > ? AND at > ? ORDER BY id LIMIT 200000")
      .all(this.lastId, now - DAY_MS - HOUR_MS) as { id: number; at: number; kind: string; flagged: number; usd: number; estimated: number }[];
    for (const r of rows) {
      const m = Math.floor(r.at / MINUTE);
      const b = this.buckets.get(m) ?? emptyBucket();
      if (r.kind === "ops") b.ops += r.usd;
      else if (r.flagged) b.flagged += r.usd;
      else b.requests += r.usd;
      if (r.estimated) b.estimated += r.usd;
      b.runs++;
      this.buckets.set(m, b);
    }
    if (rows.length) this.lastId = rows[rows.length - 1].id;
    else if (!this.lastId) this.lastId = (this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM spend").get() as { id: number }).id;
  }

  // Spend since `from` (ms), from the buckets.
  spentSince(from: number): number {
    const m0 = Math.floor(from / MINUTE);
    let s = 0;
    for (const [m, b] of this.buckets) if (m >= m0) s += total(b);
    return s;
  }

  private hourRows(now: number): { at: number; usd: number }[] {
    const m0 = Math.floor((now - HOUR_MS) / MINUTE);
    return [...this.buckets].filter(([m]) => m >= m0).sort((a, b) => a[0] - b[0]).map(([m, b]) => ({ at: (m + 1) * MINUTE, usd: total(b) }));
  }

  refresh(now = Date.now()): Published {
    try {
      this.load(now);
      const oldest = Math.floor((now - DAY_MS - HOUR_MS) / MINUTE);
      for (const m of this.buckets.keys()) if (m < oldest) this.buckets.delete(m);
      // What a request run typically costs at each level: the median of the latest bills, so
      // one long, expensive run doesn't make everyone's next request look unaffordable.
      const rows = this.db.prepare("SELECT level, usd FROM spend WHERE kind = 'http' AND estimated = 0 ORDER BY id DESC LIMIT 1000").all() as { level: string; usd: number }[];
      const any = median(rows.map((r) => r.usd)) ?? DEFAULT_ESTIMATE_USD;
      const of = (l: string) => rows.filter((r) => r.level === l).map((r) => r.usd);
      const calm = median(of("calm")), elevated = median(of("elevated")), attack = median(of("attack"));
      // A raised level with no bills of its own yet runs a bigger model than calm does: price it
      // no lower than the ops agent's checks (the biggest model on the shipped settings).
      const ops = median((this.db.prepare("SELECT usd FROM spend WHERE kind = 'ops' AND estimated = 0 ORDER BY id DESC LIMIT 50").all() as { usd: number }[]).map((r) => r.usd));
      const raised = Math.max(any, ops ?? 0);
      this.estimates = { calm: calm ?? any, elevated: elevated ?? Math.max(calm ?? 0, raised), attack: attack ?? Math.max(elevated ?? 0, raised), any };
      this.estimateN = { calm: of("calm").length, elevated: of("elevated").length, attack: of("attack").length };
    } catch (e) {
      log.warn("budget.load_failed", { error: (e as Error).message });
    }
    const b = this.app().budget ?? null;
    const start = dayStart(now);
    const day = this.spentSince(start);
    const hour = this.spentSince(now - HOUR_MS);
    let state: BudgetState = "ok";
    let outUntil: number | null = null;
    let outScope: "day" | "hour" | null = null;
    if (b) {
      // Out when the next run at the site's level wouldn't fit beside what is in flight: the
      // same test admit() makes. Once out, it takes 5% of a cap freeing up to be back, so a
      // site at its cap, letting a run through as each minute ages out, doesn't flap.
      const need = this.siteNeed(this.siteLevel());
      const room = this.last.state === "out" ? 0.95 : 1;
      if (b.usd_per_day !== null && day + need > b.usd_per_day * room) [state, outUntil, outScope] = ["out", start + DAY_MS, "day"];
      if (b.usd_per_hour !== null && hour + need > b.usd_per_hour * room) {
        const t = freesAt(this.hourRows(now), hour, need, b.usd_per_hour * room, HOUR_MS, now);
        if (state !== "out" || t > outUntil!) [state, outUntil, outScope] = ["out", t, "hour"];
      }
      const share = b.tight_pct / 100;
      if (state === "ok" && ((b.usd_per_day !== null && day >= share * b.usd_per_day) || (b.usd_per_hour !== null && hour >= share * b.usd_per_hour))) state = "tight";
    }
    const prev = this.last;
    const changed = state !== prev.state;
    this.last = {
      at: now,
      enabled: !!b,
      state,
      since: changed ? now : prev.since,
      caps: b,
      pct: clampPct(this.pct()),
      day: { spent: round(day), start, resets_at: start + DAY_MS },
      hour: { spent: round(hour) },
      out_until: outUntil,
      out_scope: outScope,
      estimate: { calm: round6(this.estimates.calm), elevated: round6(this.estimates.elevated), attack: round6(this.estimates.attack), any: round6(this.estimates.any) },
      estimate_n: { ...this.estimateN },
    };
    try {
      if (changed) {
        const worse = STATES.indexOf(state) > STATES.indexOf(prev.state);
        const data = { from: prev.state, to: state, day: round(day), hour: round(hour), usd_per_day: b?.usd_per_day ?? null, usd_per_hour: b?.usd_per_hour ?? null, ...(outScope ? { window: outScope } : {}) };
        event(this.db, worse ? "warn" : "info", "budget.state", data);
        log[worse ? "warn" : "info"]("budget.state", data);
        // Once an hour at most: a site held at its cap can go out, back and out again. The
        // ticket table covers a restart in between.
        const told =
          state === "out" &&
          (now - this.toldAt < HOUR_MS || !!this.db.prepare("SELECT 1 FROM escalations WHERE subject LIKE 'Thinking budget spent%' AND at > ?").get(now - HOUR_MS));
        if (state === "out" && !told) {
          this.toldAt = now;
          this.escalate(
            `Thinking budget spent: new agent runs paused until ${new Date(outUntil!).toISOString()}`,
            `The site has spent $${round(day)} today (cap ${b?.usd_per_day ?? "none"}) and $${round(hour)} in the last hour (cap ${b?.usd_per_hour ?? "none"}). Requests that need the model get 503 until then; only answers already in the cache carry on, so nobody can log in, sign up or play. To allow more, raise "budget" in site/models.json and reload (sudo systemctl reload ia-gateway ia-worker).`,
          );
        }
      }
      heartbeat(this.db, "budget", this.last);
    } catch (e) {
      log.warn("budget.publish_failed", { error: (e as Error).message });
    }
    return this.last;
  }

  // The typical price of one request run at an alert level.
  priceAt(level: string | null): number {
    return this.estimates[level as "calm" | "elevated" | "attack"] ?? this.estimates.any;
  }

  // What the site would have committed with one more run at `level`: every request run queued
  // or running, each at its own level's price, plus that one.
  private siteNeed(level: string): number {
    const rows = this.db.prepare("SELECT level, COUNT(*) AS n FROM jobs WHERE kind = 'http' AND state IN ('queued', 'running') GROUP BY level").all() as { level: string | null; n: number }[];
    return rows.reduce((a, r) => a + r.n * this.priceAt(r.level), 0) + this.priceAt(level);
  }

  // May this visitor start a new agent run at `level`? The gateway asks inside the transaction
  // that would queue it, so what is in flight can't change underneath.
  admit(o: { client: string; addr: string; flagged: boolean; level: string; now?: number }): Verdict {
    const b = this.app().budget;
    if (!b) return OK;
    const now = o.now ?? Date.now();
    // Bills that came in since the last refresh: one indexed read, usually of nothing.
    try {
      this.load(now);
    } catch (e) {
      log.warn("budget.load_failed", { error: (e as Error).message });
    }
    const est = this.priceAt(o.level);
    // the site: what is already spent, plus every run in flight, plus this one
    const siteNeed = this.siteNeed(o.level);
    const start = dayStart(now);
    const day = this.spentSince(start);
    if (b.usd_per_day !== null && day + siteNeed > b.usd_per_day) return refusal("site", "day", (start + DAY_MS - now) / 1000, b.usd_per_day);
    const hour = this.spentSince(now - HOUR_MS);
    if (b.usd_per_hour !== null && hour + siteNeed > b.usd_per_hour) {
      return refusal("site", "hour", Math.max(5, (freesAt(this.hourRows(now), hour, siteNeed, b.usd_per_hour, HOUR_MS, now) - now) / 1000), b.usd_per_hour);
    }
    const pct = clampPct(this.pct()) / 100;
    const one = (scope: "visitor" | "address", key: string, capUsd: number | null): Verdict => {
      if (capUsd === null || !key) return OK;
      const cap = capUsd * pct;
      const col = scope === "visitor" ? "client" : "addr";
      const spent = (this.db.prepare(`SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE ${col} = ? AND at > ?`).get(key, now - HOUR_MS) as { s: number }).s;
      const inflight = (this.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE ${col} = ? AND state IN ('queued', 'running')`).get(key) as { n: number }).n;
      // The first run in an hour always fits, however small the allowance and pricey the level.
      if (spent === 0 && inflight === 0) return OK;
      const need = (inflight + 1) * est;
      if (spent + need <= cap) return OK;
      const rows = this.db.prepare(`SELECT at, usd FROM spend WHERE ${col} = ? AND at > ? ORDER BY at`).all(key, now - HOUR_MS) as { at: number; usd: number }[];
      return refusal(scope, "hour", Math.max(5, (freesAt(rows, spent, need, cap, HOUR_MS, now) - now) / 1000), cap);
    };
    const v = one("visitor", o.client, o.flagged ? (b.flagged_usd_per_hour ?? b.visitor_usd_per_hour) : b.visitor_usd_per_hour);
    if (!v.ok) return v;
    return one("address", o.addr, b.address_usd_per_hour);
  }

  // /_ia/info/budget: totals, never who. Where the money went over the last 24 hours, by hour.
  publicInfo(now = Date.now()) {
    const p = this.last;
    const hours: { t: number; requests: number; flagged: number; ops: number }[] = [];
    const h0 = Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
    for (let i = 0; i < 24; i++) hours.push({ t: h0 + i * HOUR_MS, requests: 0, flagged: 0, ops: 0 });
    const split = { requests: 0, flagged: 0, ops: 0, estimated: 0, runs: 0 };
    for (const [m, b] of this.buckets) {
      const t = m * MINUTE;
      if (t < now - DAY_MS) continue;
      split.requests += b.requests;
      split.flagged += b.flagged;
      split.ops += b.ops;
      split.estimated += b.estimated;
      split.runs += b.runs;
      const i = Math.floor((t - h0) / HOUR_MS);
      if (i >= 0 && i < 24) (hours[i].requests += b.requests), (hours[i].flagged += b.flagged), (hours[i].ops += b.ops);
    }
    let refused = { visitors: 0, requests: 0, site: 0 };
    try {
      const r = this.db
        .prepare("SELECT COUNT(*) AS n, SUM(status = 503) AS site, COUNT(DISTINCT client) AS visitors FROM activity WHERE handled_by = 'budget' AND at > ?")
        .get(now - DAY_MS) as { n: number; site: number | null; visitors: number };
      refused = { requests: r.n, site: r.site ?? 0, visitors: r.visitors };
    } catch {
      /* counts only */
    }
    const changes = (this.db.prepare("SELECT at, data FROM events WHERE kind = 'budget.state' ORDER BY id DESC LIMIT 8").all() as { at: number; data: string }[]).map((e) => {
      const d = JSON.parse(e.data);
      return { at: e.at, from: d.from, to: d.to, window: d.window ?? null };
    });
    const r4 = (n: number) => Math.round(n * 1e6) / 1e6;
    return {
      now,
      enabled: p.enabled,
      state: p.state,
      since: p.since,
      caps: p.caps,
      visitor_pct: p.pct,
      day: p.day,
      hour: p.hour,
      out_until: p.out_until,
      out_scope: p.out_scope,
      cost_per_run: p.estimate,
      cost_runs: p.estimate_n ?? { calm: 0, elevated: 0, attack: 0 },
      last_24h: { requests: r4(split.requests), flagged: r4(split.flagged), ops: r4(split.ops), estimated: r4(split.estimated), runs: split.runs },
      hourly: hours.map((h) => ({ t: h.t, requests: r4(h.requests), flagged: r4(h.flagged), ops: r4(h.ops) })),
      refused_24h: refused,
      changes,
    };
  }
}

const round = (n: number) => Math.round(n * 1e4) / 1e4;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6; // a calm run costs a tenth of a cent
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export const clampPct = (v: unknown) => (Number.isFinite(Number(v)) ? Math.min(100, Math.max(MIN_PCT, Math.round(Number(v)))) : 100);

function emptyPublished(t: number): Published {
  return {
    at: t,
    enabled: false,
    state: "ok",
    since: t,
    caps: null,
    pct: 100,
    day: { spent: 0, start: dayStart(t), resets_at: dayStart(t) + DAY_MS },
    hour: { spent: 0 },
    out_until: null,
    out_scope: null,
    estimate: { calm: DEFAULT_ESTIMATE_USD, elevated: DEFAULT_ESTIMATE_USD, attack: DEFAULT_ESTIMATE_USD, any: DEFAULT_ESTIMATE_USD },
    estimate_n: { calm: 0, elevated: 0, attack: 0 },
  };
}

// What the gateway last published (the worker and the CLI read it). null before the first.
export function readBudget(db: DB): Published | null {
  try {
    const row = db.prepare("SELECT data FROM heartbeats WHERE name = 'budget'").get() as { data: string } | undefined;
    const p = row ? (JSON.parse(row.data) as Published) : null;
    return p && STATES.includes(p.state) ? p : null;
  } catch {
    return null;
  }
}

// What the ops agent is told: the published totals, plus who is spending, without who.
export function budgetForOps(db: DB, now = Date.now()) {
  const p = readBudget(db);
  if (!p) return null;
  const since = now - HOUR_MS;
  const top = db.prepare("SELECT addr, SUM(usd) AS usd FROM spend WHERE at > ? AND kind = 'http' GROUP BY addr ORDER BY usd DESC LIMIT 3").all(since) as { addr: string; usd: number }[];
  const all = (db.prepare("SELECT COALESCE(SUM(usd), 0) AS s, COALESCE(SUM(CASE WHEN flagged = 1 THEN usd END), 0) AS f, COUNT(DISTINCT addr) AS addrs FROM spend WHERE at > ? AND kind = 'http'").get(since) as { s: number; f: number; addrs: number });
  const refused = db
    .prepare("SELECT COUNT(*) AS n, SUM(status = 503) AS site, COUNT(DISTINCT client) AS visitors FROM activity WHERE handled_by = 'budget' AND at > ?")
    .get(since) as { n: number; site: number | null; visitors: number };
  const share = (v: number) => (all.s > 0 ? Math.round((v / all.s) * 100) : 0);
  return {
    state: p.state,
    since: new Date(p.since).toISOString(),
    caps_usd: p.caps,
    visitor_budget_pct: p.pct,
    spent_today_usd: p.day.spent,
    spent_last_hour_usd: p.hour.spent,
    paused_until: p.out_until ? new Date(p.out_until).toISOString() : null,
    average_request_run_usd: p.estimate,
    last_hour: {
      request_spend_usd: round(all.s),
      flagged_visitors_share_pct: share(all.f),
      addresses: all.addrs,
      top_addresses_share_pct: top.map((t) => share(t.usd)),
      turned_away: { requests: refused.n, site_wide: refused.site ?? 0, visitors: refused.visitors },
    },
  };
}
