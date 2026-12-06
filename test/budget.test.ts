// The thinking budget (src/budget.ts): the models.json section, how addresses are counted,
// the ledger, admission for a visitor, an address and the site, when a refused visitor may
// come back, the states and what they announce, the ops agent's knob, and what is public.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  addrKey,
  addrOf,
  median,
  BudgetMonitor,
  budgetForOps,
  DAY_MS,
  dayStart,
  DEFAULT_ESTIMATE_USD,
  estimateUsd,
  freesAt,
  HOUR_MS,
  readBudget,
  recordSpend,
} from "../src/budget.ts";
import { type AppConfig, type BudgetConfig, config, loadApp, parseBudget } from "../src/config.ts";
import { type DB, heartbeat, knobDefaults, openDb } from "../src/db.ts";
import { MockEngine } from "../src/engine/mock.ts";
import { AppStore } from "../src/store.ts";
import { Worker } from "../src/worker.ts";
import { DatabaseSync } from "node:sqlite";
import { enqueue } from "../src/queue.ts";
import { calmAssessment, forRequest } from "../src/threat.ts";
import { runTool, toolsFor } from "../src/tools.ts";
import type { JobRow } from "../src/types.ts";
import type { AccessContext } from "../src/access.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const freshDb = (): DB => {
  const d = mkdtempSync(path.join(tmpdir(), "budget-"));
  dirs.push(d);
  return openDb(d);
};
const caps = (b: Partial<BudgetConfig>): BudgetConfig => ({ usd_per_day: null, usd_per_hour: null, visitor_usd_per_hour: null, address_usd_per_hour: null, flagged_usd_per_hour: null, tight_pct: 75, ...b });
const appWith = (budget: BudgetConfig | null) => ({ name: "t", routes: [], egress: [], budget }) as unknown as AppConfig;
const charge = (db: DB, o: { usd: number; client?: string; addr?: string; at?: number; kind?: "http" | "ops"; flagged?: boolean; level?: string; estimated?: boolean }) =>
  recordSpend(db, { job_id: "j", kind: o.kind ?? "http", client: o.client ?? "c1", addr: o.addr ?? "a1", flagged: !!o.flagged, level: o.level ?? "calm", model: "m", usd: o.usd, estimated: !!o.estimated, at: o.at });
const monitor = (db: DB, b: BudgetConfig | null, pct = 100, escalations: string[] = []) => new BudgetMonitor(db, () => appWith(b), () => pct, { escalate: (s) => escalations.push(s) });
const admit = (m: BudgetMonitor, o: Partial<{ client: string; addr: string; flagged: boolean; level: string; now: number }> = {}) =>
  m.admit({ client: "c1", addr: "a1", flagged: false, level: "calm", ...o });
// A request run waiting in the queue, as the gateway would have queued it.
const inFlight = (db: DB, o: { client?: string; addr?: string; level?: string } = {}) =>
  enqueue(db, { kind: "http", priority: 5, client: o.client ?? "someone", route: "x", request: {}, addr: o.addr ?? "somewhere", level: o.level ?? "calm" });

describe("models.json budget", () => {
  it("reads every cap, null for none, and a default tight_pct", () => {
    const p: string[] = [];
    assert.deepEqual(parseBudget({ usd_per_day: 25, usd_per_hour: null, visitor_usd_per_hour: 0.5 }, p), caps({ usd_per_day: 25, visitor_usd_per_hour: 0.5 }));
    assert.deepEqual(p, []);
    assert.equal(parseBudget(undefined, p), null);
    assert.equal(parseBudget(null, p), null);
  });

  it("refuses unknown settings, non-positive money, a bad tight_pct, and caps that contradict each other", () => {
    const p: string[] = [];
    parseBudget({ usd_per_week: 1, usd_per_day: -1, visitor_usd_per_hour: "1", tight_pct: 0 }, p);
    assert.equal(p.length, 4, p.join("\n"));
    const q: string[] = [];
    parseBudget({ usd_per_day: 1, usd_per_hour: 2, visitor_usd_per_hour: 0.1, flagged_usd_per_hour: 0.2 }, q);
    assert.equal(q.length, 2, q.join("\n"));
    const r: string[] = [];
    parseBudget([1], r);
    assert.equal(r.length, 1);
  });

  it("the shipped site/models.json has a budget whose caps hold together", () => {
    const b = loadApp(config.siteDir).app.budget!;
    assert.ok(b, "a budget section");
    for (const k of ["usd_per_day", "usd_per_hour", "visitor_usd_per_hour", "address_usd_per_hour", "flagged_usd_per_hour"] as const) assert.ok((b[k] ?? 0) > 0, k);
    assert.ok(b.flagged_usd_per_hour! < b.visitor_usd_per_hour! && b.visitor_usd_per_hour! < b.address_usd_per_hour! && b.usd_per_hour! < b.usd_per_day!);
  });

  it("a broken budget section stops the load with a message, like any models.json mistake", () => {
    const d = mkdtempSync(path.join(tmpdir(), "budget-site-"));
    dirs.push(d);
    for (const f of ["app.json", "APP.md"]) writeFileSync(path.join(d, f), readFileSync(path.join(config.siteDir, f)));
    writeFileSync(path.join(d, "models.json"), JSON.stringify({ budget: { usd_per_day: 0 } }));
    assert.throws(() => loadApp(d), /budget\.usd_per_day/);
  });
});

describe("addresses", () => {
  it("counts IPv4 as is and IPv6 by its /64", () => {
    assert.equal(addrOf("203.0.113.9"), "203.0.113.9");
    assert.equal(addrOf("::ffff:203.0.113.9"), "203.0.113.9");
    assert.equal(addrOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(addrOf("2001:DB8:1:2::9"), "2001:db8:1:2::/64");
    assert.equal(addrOf("[2001:db8:0:0::1]"), "2001:db8:0:0::/64");
    assert.equal(addrOf("fe80::1%eth0"), "fe80:0:0:0::/64");
    assert.equal(addrOf("::1"), "0:0:0:0::/64");
  });

  it("one key for a /64, another for the next one; salted", () => {
    assert.equal(addrKey("s", "2001:db8:1:2::1"), addrKey("s", "2001:db8:1:2:ffff:ffff:ffff:ffff"));
    assert.notEqual(addrKey("s", "2001:db8:1:2::1"), addrKey("s", "2001:db8:1:3::1"));
    assert.notEqual(addrKey("s", "203.0.113.9"), addrKey("t", "203.0.113.9"));
    assert.match(addrKey("s", "203.0.113.9"), /^[a-f0-9]{16}$/);
  });
});

describe("the ledger and estimates", () => {
  it("records billed runs, skips free ones, and estimates from the last bills", () => {
    const db = freshDb();
    assert.equal(estimateUsd(db), DEFAULT_ESTIMATE_USD);
    charge(db, { usd: 0 });
    charge(db, { usd: 0.02 });
    charge(db, { usd: 0.04 });
    charge(db, { usd: 9, estimated: true }); // a guess never feeds the next guess
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM spend").get() as { n: number }).n, 3);
    assert.ok(Math.abs(estimateUsd(db) - 0.03) < 1e-9);
    assert.ok(Math.abs(estimateUsd(db, "m") - 0.03) < 1e-9);
    assert.ok(Math.abs(estimateUsd(db, "unknown-model") - 0.03) < 1e-9);
  });

  it("median", () => {
    assert.equal(median([]), null);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
  });

  it("freesAt: when enough of a window ages out", () => {
    const now = 10 * HOUR_MS;
    const rows = [{ at: now - 50 * 60_000, usd: 0.3 }, { at: now - 20 * 60_000, usd: 0.3 }];
    assert.equal(freesAt(rows, 0.6, 0.1, 1, HOUR_MS, now), now); // fits already
    assert.equal(freesAt(rows, 0.6, 0.5, 1, HOUR_MS, now), now + 10 * 60_000); // once the first leaves
    assert.equal(freesAt(rows, 0.6, 0.9, 1, HOUR_MS, now), now + 40 * 60_000); // once both have
    assert.equal(freesAt(rows, 0.6, 2, 1, HOUR_MS, now), now + HOUR_MS); // never: wait out the window
  });
});

describe("admission", () => {
  it("lets everything through with no budget", () => {
    const db = freshDb();
    charge(db, { usd: 1000 });
    const m = monitor(db, null);
    m.refresh();
    assert.deepEqual(admit(m), { ok: true });
  });

  it("a visitor: up to the allowance, counting this run at the recent average, then 429 with when to come back", () => {
    const db = freshDb();
    const now = Date.now();
    const m = monitor(db, caps({ visitor_usd_per_hour: 0.1 }));
    charge(db, { usd: 0.04, at: now - 40 * 60_000 });
    charge(db, { usd: 0.04, at: now - 10 * 60_000 });
    m.refresh(now);
    // the average run costs 0.04: 0.08 spent + 0.04 > 0.1
    const v = admit(m, { now });
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.deepEqual([v.scope, v.status, v.window], ["visitor", 429, "hour"]);
    // back once the 40-minute-old charge leaves the hour
    assert.ok(Math.abs(v.retry_after_s - 20 * 60) <= 1, String(v.retry_after_s));
    assert.match(v.message, /share of the model's time/);
    assert.doesNotMatch(v.message, /\$/, "a visitor isn't told the size of their allowance");
    // someone else is fine
    assert.deepEqual(admit(m, { client: "c2", addr: "a2", now }), { ok: true });
  });

  it("counts the visitor's runs still in flight", () => {
    const db = freshDb();
    const m = monitor(db, caps({ visitor_usd_per_hour: 0.1 }));
    charge(db, { usd: 0.02, client: "other" }); // sets the average run at 0.02, spent by someone else
    m.refresh();
    assert.equal(admit(m).ok, true);
    for (let i = 0; i < 5; i++) enqueue(db, { kind: "http", priority: 5, client: "c1", route: "x", request: {}, addr: "a1" });
    // 5 in flight + this one at 0.02 each = 0.12 > 0.1
    const v = admit(m);
    assert.equal(v.ok, false);
    assert.equal(!v.ok && v.scope, "visitor");
  });

  it("the first run in an hour always fits, and one expensive run doesn't make everyone's look unaffordable", () => {
    const db = freshDb();
    for (let i = 0; i < 9; i++) charge(db, { usd: 0.01, client: `v${i}`, addr: `a${i}` });
    charge(db, { usd: 0.9, client: "whale", addr: "whale" }); // one long run at a raised level
    const m = monitor(db, caps({ visitor_usd_per_hour: 0.05, flagged_usd_per_hour: 0.001 }));
    m.refresh();
    assert.equal(m.current.estimate.calm, 0.01, "the median, not the mean (0.099)");
    assert.equal(admit(m, { client: "new", addr: "new" }).ok, true);
    // a flagged newcomer whose whole allowance is less than one run still gets one
    assert.equal(admit(m, { client: "new2", addr: "new2", flagged: true }).ok, true);
    charge(db, { usd: 0.01, client: "new2", addr: "new2", flagged: true });
    assert.equal(admit(m, { client: "new2", addr: "new2", flagged: true }).ok, false);
  });

  it("a flagged visitor gets the smaller allowance", () => {
    const db = freshDb();
    const m = monitor(db, caps({ visitor_usd_per_hour: 1, flagged_usd_per_hour: 0.05 }));
    charge(db, { usd: 0.03 });
    m.refresh();
    assert.equal(admit(m).ok, true);
    const v = admit(m, { flagged: true });
    assert.equal(!v.ok && v.scope, "visitor");
  });

  it("an address: all its visitors together", () => {
    const db = freshDb();
    const m = monitor(db, caps({ visitor_usd_per_hour: 1, address_usd_per_hour: 0.1 }));
    for (const c of ["ua1", "ua2", "ua3"]) charge(db, { usd: 0.03, client: c, addr: "shared" });
    m.refresh();
    const v = admit(m, { client: "ua4", addr: "shared" });
    assert.equal(v.ok, false);
    assert.deepEqual(!v.ok && [v.scope, v.status], ["address", 429]);
    assert.match(!v.ok ? v.message : "", /your address/);
    assert.equal(admit(m, { client: "ua4", addr: "elsewhere" }).ok, true);
  });

  it("visitor_budget_pct scales every visitor's allowance, never below 5% or above 100%", () => {
    const db = freshDb();
    charge(db, { usd: 0.02 });
    charge(db, { usd: 0.02 });
    assert.equal((m => (m.refresh(), admit(m).ok))(monitor(db, caps({ visitor_usd_per_hour: 0.1 }), 100)), true); // 0.04 + 0.02 <= 0.1
    assert.equal((m => (m.refresh(), admit(m).ok))(monitor(db, caps({ visitor_usd_per_hour: 0.1 }), 50)), false); // 0.04 + 0.02 > 0.05
    assert.equal((m => (m.refresh(), admit(m).ok))(monitor(db, caps({ visitor_usd_per_hour: 0.1 }), 1000)), true); // clamped to 100
  });

  it("the site's day: 503 until midnight UTC, whoever asks", () => {
    const db = freshDb();
    const now = dayStart(Date.now()) + 15 * HOUR_MS + 30 * 60_000;
    const m = monitor(db, caps({ usd_per_day: 1 }));
    charge(db, { usd: 0.5, at: now - 5 * HOUR_MS, client: "x" });
    charge(db, { usd: 0.49, at: now - HOUR_MS, client: "y" });
    charge(db, { usd: 5, at: dayStart(now) - 60_000, client: "z" }); // yesterday: doesn't count
    m.refresh(now);
    const v = admit(m, { now, client: "fresh", addr: "fresh" });
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.deepEqual([v.scope, v.status, v.window], ["site", 503, "day"]);
    assert.equal(v.retry_after_s, 8.5 * 3600);
    assert.match(v.message, /today's thinking budget \(\$1\)/);
  });

  it("the site's hour, counting every run in flight", () => {
    const db = freshDb();
    const now = Date.now();
    const m = monitor(db, caps({ usd_per_hour: 1 }));
    charge(db, { usd: 0.5, at: now - 30 * 60_000 });
    charge(db, { usd: 0.1, at: now - 5 * 60_000 });
    m.refresh(now);
    // the average run costs 0.3: 0.6 spent + this run fits; with one more in flight it doesn't
    assert.equal(admit(m, { now }).ok, true);
    inFlight(db);
    const v = admit(m, { now, client: "fresh", addr: "fresh" });
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.deepEqual([v.scope, v.status, v.window], ["site", 503, "hour"]);
    // back once the 30-minute-old 0.5 leaves the hour (counted by the minute: up to one later)
    assert.ok(v.retry_after_s >= 29 * 60 && v.retry_after_s <= 31 * 60 + 1, String(v.retry_after_s));
    assert.match(v.message, /this hour's thinking budget/);
  });
});

describe("pricing what is in flight", () => {
  it("each queued run at its own level's price, so an attack's runs aren't counted at calm prices", () => {
    const db = freshDb();
    for (let i = 0; i < 20; i++) charge(db, { usd: 0.001, client: `c${i}`, addr: `a${i}` });
    for (let i = 0; i < 3; i++) charge(db, { usd: 0.03, client: `x${i}`, addr: `x${i}`, level: "attack" });
    const m = monitor(db, caps({ usd_per_hour: 1 }));
    m.refresh();
    assert.equal(m.current.estimate.any, 0.001, "the median across levels is a calm run");
    assert.equal(m.priceAt("attack"), 0.03);
    // 0.069 spent; 30 attack runs in flight are 0.90 more: the next one doesn't fit, a calm one neither
    for (let i = 0; i < 30; i++) inFlight(db, { level: "attack" });
    const v = admit(m, { client: "fresh", addr: "fresh" });
    assert.equal(v.ok, false);
    assert.equal(!v.ok && v.scope, "site");
    assert.equal(m.refresh().state, "out", "the published state agrees with admission");
  });

  it("a raised level with no bills yet is priced no lower than the ops agent's checks", () => {
    const db = freshDb();
    charge(db, { usd: 0.001 });
    charge(db, { usd: 0.012, kind: "ops", client: "ops", addr: "" });
    const m = monitor(db, caps({}));
    m.refresh();
    assert.deepEqual([m.priceAt("calm"), m.priceAt("elevated"), m.priceAt("attack")], [0.001, 0.012, 0.012]);
    assert.deepEqual(m.current.estimate_n, { calm: 1, elevated: 0, attack: 0 });
  });
});

describe("states", () => {
  it("ok, then tight past tight_pct, then out: announced once each, the owner told when it runs out", () => {
    const db = freshDb();
    const told: string[] = [];
    const m = monitor(db, caps({ usd_per_day: 1, tight_pct: 50 }), 100, told);
    const now = Date.now();
    charge(db, { usd: 0.1, at: now - 1000 });
    assert.equal(m.refresh(now).state, "ok");
    charge(db, { usd: 0.45, at: now - 500 });
    assert.equal(m.refresh(now).state, "tight");
    assert.equal(m.tight, true);
    charge(db, { usd: 0.5, at: now - 100 });
    const p = m.refresh(now);
    assert.equal(p.state, "out");
    assert.equal(p.out_scope, "day");
    assert.equal(p.out_until, dayStart(now) + DAY_MS);
    m.refresh(now);
    const events = db.prepare("SELECT data FROM events WHERE kind = 'budget.state' ORDER BY id").all() as { data: string }[];
    assert.deepEqual(events.map((e) => JSON.parse(e.data).to), ["tight", "out"]);
    assert.equal(told.length, 1);
    assert.match(told[0], /paused until/);
  });

  it("once out, stays out until 5% of the cap frees up, and tells the owner once an hour at most", () => {
    const db = freshDb();
    const told: string[] = [];
    const m = monitor(db, caps({ usd_per_hour: 1, tight_pct: 50 }), 100, told);
    const now = Date.now();
    const MIN = 60_000;
    charge(db, { usd: 0.03, at: now - 59 * MIN }); // leaves the hour first
    charge(db, { usd: 0.03, at: now - 50 * MIN }); // then this one
    for (let i = 0; i < 93; i++) charge(db, { usd: 0.01, at: now - 1000 });
    assert.equal(m.refresh(now).state, "out"); // 0.99 spent: a 0.01 run doesn't fit under 1
    assert.equal(told.length, 1);
    // 0.96 spent: a run fits under the cap, so one is let through, but the site stays out
    const t1 = now + 3 * MIN;
    assert.equal(m.refresh(t1).state, "out");
    assert.equal(admit(m, { now: t1, client: "fresh", addr: "fresh" }).ok, true);
    // 0.93 spent: 5% of the cap is free again
    const t2 = now + 12 * MIN;
    assert.equal(m.refresh(t2).state, "tight");
    // and back to the cap: out again, without a second ticket within the hour
    for (let i = 0; i < 6; i++) charge(db, { usd: 0.01, at: t2 - 500 });
    assert.equal(m.refresh(t2).state, "out");
    assert.equal(told.length, 1);
    const events = (db.prepare("SELECT data FROM events WHERE kind = 'budget.state' ORDER BY id").all() as { data: string }[]).map((e) => JSON.parse(e.data).to);
    assert.deepEqual(events, ["out", "tight", "out"]);
  });

  it("publishes for the worker, the CLI and a restart, and keeps the state across one", () => {
    const db = freshDb();
    charge(db, { usd: 2 });
    const m = monitor(db, caps({ usd_per_hour: 1 }));
    m.refresh();
    assert.equal(readBudget(db)?.state, "out");
    const again = monitor(db, caps({ usd_per_hour: 1 }));
    assert.equal(again.current.state, "out");
    again.refresh();
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'budget.state'").get() as { n: number }).n, 1, "a restart doesn't announce it again");
    assert.equal(again.spentSince(Date.now() - HOUR_MS), 2, "the ledger is reloaded");
  });

  it("the public summary has totals, never who", () => {
    const db = freshDb();
    charge(db, { usd: 0.25, client: "c0ffee00c0ffee00c0ffee00c0ffee00", addr: "deadbeefdeadbeef" });
    charge(db, { usd: 0.5, client: "c0ffee00c0ffee00c0ffee00c0ffee00", addr: "deadbeefdeadbeef", flagged: true });
    charge(db, { usd: 0.25, kind: "ops", client: "ops" });
    const m = monitor(db, caps({ usd_per_day: 10 }));
    m.refresh();
    const info = m.publicInfo();
    assert.deepEqual([info.last_24h.requests, info.last_24h.flagged, info.last_24h.ops], [0.25, 0.5, 0.25]);
    assert.equal(info.hourly.length, 24);
    assert.equal(Math.round(info.hourly.reduce((a, h) => a + h.requests + h.flagged + h.ops, 0) * 1e6) / 1e6, 1);
    const text = JSON.stringify(info);
    assert.ok(!text.includes("c0ffee") && !text.includes("deadbeef"), "no visitor or address ids");
    const ops = budgetForOps(db)!;
    assert.equal(ops.last_hour.flagged_visitors_share_pct, 67);
    assert.ok(!JSON.stringify(ops).includes("deadbeef"), "the ops agent gets shares, not ids");
  });
});

describe("alert levels while the budget is tight", () => {
  const access = (probes: string[]): AccessContext =>
    ({ window_min: 15, client: { requests: 3, last_min: 3, first_seen_min_ago: 1, status: { "2xx": 3, "3xx": 0, "4xx": 0, "5xx": 0 }, rate_limited: 0, blocked: 0, not_found: 0, login_failures: 0, writes: 0, edge_hits: 0, distinct_paths: 1, top: [], probes }, same_ip: null, recent_agent_decisions: [], recent_rejections: [], site: { requests_last_min: 0, clients_last_min: 0, rate_limited_last_min: 0 }, restricted_until: null }) as AccessContext;
  const site = (level: "calm" | "elevated" | "attack", source: "signals" | "ops" | "operator" = "signals") => ({ ...calmAssessment(), level, source });

  it("an ordinary visitor is answered on the calm model; one whose traffic looks wrong still gets more", () => {
    const plain = forRequest(site("elevated"), access([]), { focus: true });
    assert.equal(plain.level, "calm");
    assert.equal(plain.context.budget_focus, true);
    assert.equal(plain.context.site, "elevated");
    const prober = forRequest(site("elevated"), access(["/.env"]), { focus: true });
    assert.equal(prober.level, "attack");
    assert.equal(prober.context.budget_focus, undefined);
  });

  it("changes nothing when the budget is fine, when the site is calm, or when the operator holds the level", () => {
    assert.equal(forRequest(site("elevated"), access([]), { focus: false }).level, "elevated");
    assert.equal(forRequest(site("calm"), access([]), { focus: true }).context.budget_focus, undefined);
    assert.equal(forRequest(site("attack", "operator"), access([]), { focus: true }).level, "attack");
  });

  it("a level the ops agent raised on purpose still reaches everyone: it saw what the flags miss", () => {
    const r = forRequest(site("attack", "ops"), access([]), { focus: true });
    assert.equal(r.level, "attack");
    assert.equal(r.context.budget_focus, undefined);
  });
});

describe("queueing", () => {
  it("asks admission inside the transaction, only for a job that would be added", () => {
    const db = freshDb();
    let asked = 0;
    const no = () => (asked++, "no" as const);
    const first = enqueue(db, { kind: "http", priority: 5, client: "c", route: "x", request: {}, coalesceKey: "k", idemKey: "i" }, () => null);
    assert.ok("id" in first && !first.reused);
    // joining the identical read in flight, or retrying the same write, is never refused
    const join = enqueue(db, { kind: "http", priority: 5, client: "c", route: "x", request: {}, coalesceKey: "k" }, no);
    const retry = enqueue(db, { kind: "http", priority: 5, client: "c", route: "x", request: {}, idemKey: "i" }, no);
    assert.ok("id" in join && join.reused && "id" in retry && retry.reused);
    assert.equal(asked, 0);
    // new work is asked about, and a refusal adds nothing
    const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
    const fresh = enqueue(db, { kind: "http", priority: 5, client: "c", route: "x", request: {}, coalesceKey: "other", idemKey: "new" }, no);
    assert.deepEqual(fresh, { refused: "no" });
    assert.equal(asked, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n, before);
  });
});

describe("the ops agent while the budget is out", () => {
  const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";
  it("keeps the calm cadence: a level going up doesn't call it straight away", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, async () => {
    const d = mkdtempSync(path.join(tmpdir(), "budget-ops-"));
    dirs.push(d);
    const db = openDb(d);
    const store = await AppStore.open(d, config.siteDir, db);
    const w = new Worker(db, store, { ...config, dataDir: d, opsIntervalS: 300 }, new MockEngine());
    const raised = { ...calmAssessment(), level: "attack" as const, source: "signals" as const };
    heartbeat(db, "alert", raised);
    const opsJobs = () => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'ops'").get() as { n: number }).n;
    const now = Date.now();
    // out of budget: the rise waits for the calm cadence
    heartbeat(db, "budget", { at: now, enabled: true, state: "out", since: now, caps: null, pct: 100, day: { spent: 0, start: 0, resets_at: 0 }, hour: { spent: 0 }, out_until: now + HOUR_MS, out_scope: "hour", estimate: { calm: 0, elevated: 0, attack: 0, any: 0 }, estimate_n: { calm: 0, elevated: 0, attack: 0 } });
    assert.equal(w.opsTick(now + 1000), false);
    assert.equal(w.opsTick(now + 120_000), false, "attack's 60-second cadence doesn't apply");
    assert.equal(w.opsTick(now + 301_000), true, "the calm one does");
    assert.equal(opsJobs(), 1);
    store.close();
    db.close();
  });
});

describe("the ops agent's knob", () => {
  it("visitor_budget_pct: 5..100, so the agent can tighten the allowances but never loosen them past the owner's", async () => {
    const db = freshDb();
    const app = loadApp(config.siteDir).app;
    const set = toolsFor("ops", config, app).find((t) => t.name === "set_knob")!;
    const job = { id: "ops1", kind: "ops", client: "ops" } as JobRow;
    const ctx = { db, cfg: config, app, job, tx: null as never, knobDefaults: knobDefaults(config) };
    for (const value of [101, 1000, 4, 0, 50.5, "100"]) {
      const r = await runTool(set, { name: "visitor_budget_pct", value, reason: "test" }, ctx);
      assert.equal(r.isError, true, `${value} should be refused`);
    }
    const ok = await runTool(set, { name: "visitor_budget_pct", value: 40, reason: "many addresses each spending a little" }, ctx);
    assert.equal(ok.isError, false, ok.text);
    assert.equal(JSON.parse(ok.text).to, 40);
    assert.ok(!toolsFor("http", config, app).some((t) => t.name === "set_knob"), "the request agent has no knobs");
  });
});
