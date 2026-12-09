// Alert levels (src/threat.ts): the scoring, the cool-down, holds, one visitor's level,
// the ops agent's cadence, and the models.json settings behind them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { type AccessContext, AccessTracker } from "../src/access.ts";
import { levelSettings, loadApp } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import {
  AlertMonitor,
  alertScale,
  type AutoState,
  calmAssessment,
  combine,
  COOLDOWN_MS,
  forRequest,
  type Hold,
  judge,
  opsDue,
  opsEvery,
  readAssessment,
  readHold,
  reasonText,
  RULES,
  scaleRules,
  type Signals,
  step,
  type TrafficSignals,
  visitorFlags,
  writeHold,
} from "../src/threat.ts";

const quiet: Signals = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0, restricted: 0, banned: 0, canaries: 0, tripped: 0, duress: 0 };
const sig = (s: Partial<Signals>): Signals => ({ ...quiet, ...s });

describe("judge: signals to a level", () => {
  it("is calm with nothing going on, and with background noise", () => {
    assert.deepEqual(judge(quiet), { level: "calm", why: [] });
    // the odd scanner trying a few paths, a player mistyping a password
    assert.equal(judge(sig({ probes: 6, probers: 2, login_failures: 3, rate_limited: 4, api_404: 10 })).level, "calm");
  });

  it("goes to elevated at a threshold and says which", () => {
    const j = judge(sig({ probes: 20, probers: 1 }));
    assert.equal(j.level, "elevated");
    assert.deepEqual(j.why.map(reasonText), ["20 scanner probes"]);
  });

  it("goes to attack at the attack threshold", () => {
    assert.equal(judge(sig({ probes: 200, probers: 1 })).level, "attack");
    assert.equal(judge(sig({ login_failures: 100 })).level, "attack");
    assert.equal(judge(sig({ restricted: 3 })).level, "attack");
  });

  it("treats two kinds of trouble at once as an attack", () => {
    const j = judge(sig({ probes: 25, probers: 1, login_failures: 12 }));
    assert.equal(j.level, "attack");
    assert.ok(j.why.some((r) => r.key === "several"));
  });

  it("does not count the agents' own verdicts as a second front", () => {
    // a scanner the request agent then blocked is one attacker, handled
    assert.equal(judge(sig({ probes: 25, probers: 1, restricted: 1 })).level, "elevated");
  });

  it("words its reasons in the singular and plural", () => {
    assert.equal(reasonText({ key: "restricted", n: 1, level: "elevated", at: 1 }), "1 visitor blocked by the agent");
    assert.equal(reasonText({ key: "banned", n: 2, level: "attack", at: 2 }), "2 addresses banned");
  });
});

describe("step: up at once, down one level per quiet stretch", () => {
  const t0 = 1_000_000;
  const calm: AutoState = { level: "calm", since: t0, quiet_since: null, why: [] };
  const attack = judge(sig({ probes: 250, probers: 1 }));
  const nothing = judge(quiet);

  it("rises immediately", () => {
    const s = step(calm, attack, t0 + 1);
    assert.equal(s.level, "attack");
    assert.equal(s.since, t0 + 1);
  });

  it("holds through the cool-down, then drops one level at a time", () => {
    let s = step(calm, attack, t0);
    s = step(s, nothing, t0 + 1000);
    assert.equal(s.level, "attack");
    s = step(s, nothing, t0 + 1000 + COOLDOWN_MS - 1);
    assert.equal(s.level, "attack", "still cooling down");
    s = step(s, nothing, t0 + 1000 + COOLDOWN_MS);
    assert.equal(s.level, "elevated", "one step, not straight to calm");
    assert.ok(s.why.length, "keeps saying what raised it");
    s = step(s, nothing, t0 + 1000 + COOLDOWN_MS + 1000);
    assert.equal(s.level, "elevated");
    s = step(s, nothing, t0 + 1000 + 2 * COOLDOWN_MS);
    assert.equal(s.level, "calm");
    assert.deepEqual(s.why, []);
    assert.equal(s.quiet_since, null);
  });

  it("restarts the cool-down when the signals come back", () => {
    let s = step(calm, attack, t0);
    s = step(s, nothing, t0 + 1000);
    s = step(s, attack, t0 + COOLDOWN_MS - 1000); // back before the cool-down ended
    assert.equal(s.quiet_since, null);
    s = step(s, nothing, t0 + COOLDOWN_MS + 2000);
    assert.equal(s.level, "attack", "a new quiet stretch starts now");
  });
});

describe("holds", () => {
  const hold = (level: Hold["level"]): Hold => ({ level, until: Date.now() + 60_000, by: "test", reason: "test", at: Date.now() });

  it("an operator's pin wins, up or down", () => {
    assert.deepEqual(combine("attack", hold("calm"), null), { level: "calm", source: "operator" });
    assert.deepEqual(combine("calm", hold("attack"), hold("elevated")), { level: "attack", source: "operator" });
  });

  it("the ops agent's floor only raises", () => {
    assert.deepEqual(combine("calm", null, hold("elevated")), { level: "elevated", source: "ops" });
    assert.deepEqual(combine("attack", null, hold("elevated")), { level: "attack", source: "signals" });
  });

  it("are stored as knobs and expire by themselves", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "alert-holds-"));
    try {
      const db = openDb(dir);
      assert.equal(readHold(db, "pin"), null);
      writeHold(db, "pin", { level: "attack", until: Date.now() + 60_000, by: "operator", reason: "drill" });
      assert.equal(readHold(db, "pin")?.level, "attack");
      assert.equal(readHold(db, "pin", Date.now() + 61_000), null, "expired");
      writeHold(db, "pin", null);
      assert.equal(readHold(db, "pin"), null);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the access log's site-wide counts", () => {
  it("counts scanner probes, the addresses sending them, guessed API paths and rate refusals", () => {
    const t = new AccessTracker("salt");
    const now = Date.now();
    for (let i = 0; i < 4; i++) t.record("203.0.113.1", "scan", "GET", `/wp-login.php`, 404, false, false, now - 1000);
    t.record("203.0.113.2", "scan", "GET", "/.env", 404, false, false, now - 1000);
    for (let i = 0; i < 6; i++) t.record("203.0.113.3", "x", "GET", `/api/v${i}/users`, 404, false, false, now - 1000);
    t.record("203.0.113.3", "x", "POST", "/api/quiz/answer", 429, false, false, now - 1000);
    t.record("203.0.113.3", "x", "GET", "/api/me", 200, false, true, now - 1000); // nginx's limiter said REJECTED
    t.record("203.0.113.4", "old", "GET", "/.env", 404, false, false, now - 10 * 60_000); // outside the window
    assert.deepEqual(t.siteSignals(5 * 60_000, now), { probes: 5, probers: 2, api_404: 6, rate_limited: 2, login_failures: 0 });
  });

  it("counts by address: a new user agent neither multiplies nor splits an attacker", () => {
    const t = new AccessTracker("salt");
    const now = Date.now();
    for (let i = 0; i < 8; i++) t.record("203.0.113.5", `agent/${i}`, "GET", "/.env", 404, false, false, now - 1000);
    assert.equal(t.siteSignals(5 * 60_000, now).probers, 1, "eight browsers, one address");
    for (let i = 0; i < 12; i++) t.record("192.0.2.9", `rotating/${Math.floor(i / 2)}`, "POST", "/api/login", 401, false, false, now - 1000);
    assert.equal(t.siteSignals(5 * 60_000, now).login_failures, 12, "two guesses per user agent still add up");
  });

  it("does not count people who mistyped, or who followed one dead link", () => {
    const t = new AccessTracker("salt");
    const now = Date.now();
    for (let v = 0; v < 20; v++) for (let i = 0; i < 2; i++) t.record(`198.51.100.${v}`, "browser", "POST", "/api/login", 401, false, false, now - 1000);
    for (let v = 0; v < 50; v++) t.record(`198.51.100.${v}`, "browser", "GET", "/api/entries/gone", 404, false, false, now - 1000);
    const s = t.siteSignals(5 * 60_000, now);
    assert.equal(s.login_failures, 0, "40 typos from 20 people");
    assert.equal(s.api_404, 0, "50 people, one missing thing each");
    for (let i = 0; i < 12; i++) t.record("192.0.2.9", "hydra", "POST", "/api/login", 401, false, false, now - 1000);
    assert.equal(t.siteSignals(5 * 60_000, now).login_failures, 12);
  });
});

describe("one visitor", () => {
  const access = (client: Partial<NonNullable<AccessContext["client"]>> | null, extra: Partial<AccessContext> = {}): AccessContext => ({
    window_min: 15,
    client: client && {
      requests: 10, last_min: 2, first_seen_min_ago: 3, status: { "2xx": 10, "3xx": 0, "4xx": 0, "5xx": 0 }, rate_limited: 0, blocked: 0, not_found: 0,
      login_failures: 0, writes: 1, edge_hits: 0, distinct_paths: 3, top: [], probes: [], ...client,
    },
    same_ip: null,
    recent_agent_decisions: [],
    recent_rejections: [],
    site: { requests_last_min: 10, clients_last_min: 2, rate_limited_last_min: 0 },
    restricted_until: null,
    ...extra,
  });

  it("an ordinary visitor raises no flags", () => {
    assert.deepEqual(visitorFlags(access({})), []);
    assert.deepEqual(visitorFlags(access(null)), []);
  });

  it("remembers the agent's refusals after a pause", () => {
    // nothing from them in the last 15 minutes, three refusals within the hour
    const back = access(null, { recent_agent_decisions: [{ route: "POST /api/register", n: 3, ok: 0, held: 0, rejected: 3, failed: 0, decoyed: 0 }] });
    assert.deepEqual(visitorFlags(back), ["3 requests turned down by the agent in the last hour"]);
  });

  it("flags scanner paths, password guessing, rate limits, repeated refusals", () => {
    assert.deepEqual(visitorFlags(access({ probes: ["/.env"] })), ["requested scanner paths"]);
    assert.deepEqual(visitorFlags(access({ login_failures: 5 })), ["5 failed logins"]);
    assert.deepEqual(visitorFlags(access({ rate_limited: 7 })), ["refused for rate 7 times"]);
    assert.equal(visitorFlags(access({}, { recent_agent_decisions: [{ route: "POST /api/register", n: 4, ok: 1, held: 0, rejected: 3, failed: 0, decoyed: 0 }] })).length, 1);
  });

  it("does not flag a crowd behind one address (an office, a campus, a mobile carrier)", () => {
    assert.deepEqual(visitorFlags(access({}, { same_ip: { other_clients: 40, requests: 400, last_min: 60 } })), []);
  });

  it("is handled one level above the site, never above attack", () => {
    const at = (level: "calm" | "elevated" | "attack") => ({ ...calmAssessment(1), level });
    const flagged = access({ probes: ["/wp-login.php"] });
    assert.equal(forRequest(at("calm"), access({})).level, "calm");
    assert.equal(forRequest(at("calm"), flagged).level, "elevated");
    assert.equal(forRequest(at("elevated"), flagged).level, "attack");
    assert.equal(forRequest(at("attack"), flagged).level, "attack");
    assert.equal(forRequest({ ...at("calm"), source: "operator" }, flagged).level, "calm", "an operator's hold applies to everyone as is");
    const ctx = forRequest(at("elevated"), flagged).context;
    assert.equal(ctx.site, "elevated");
    assert.equal(ctx.this_request, "attack");
    assert.deepEqual(ctx.visitor, ["requested scanner paths"]);
  });
});

describe("the ops agent's cadence", () => {
  const levels = { elevated: { ops_every_s: 120 }, attack: { ops_every_s: 60 } };

  it("checks in more often at a higher level, and never when switched off", () => {
    assert.equal(opsEvery("calm", 300, levels), 300);
    assert.equal(opsEvery("elevated", 300, levels), 120);
    assert.equal(opsEvery("attack", 300, levels), 60);
    assert.equal(opsEvery("attack", 300, {}), 300, "no levels configured: the calm interval");
    assert.equal(opsEvery("attack", 0, levels), 0, "IA_OPS_INTERVAL_S=0 turns the ops agent off at every level");
  });

  it("runs straight away when the level goes up, unless the ops agent raised it", () => {
    const base = { now: 10_000, lastAt: 9_000, everyS: 60, level: "elevated" as const, lastLevel: "calm" as const };
    assert.equal(opsDue({ ...base, source: "signals" }), true);
    assert.equal(opsDue({ ...base, source: "operator" }), true);
    assert.equal(opsDue({ ...base, source: "ops" }), false);
    assert.equal(opsDue({ ...base, level: "calm", source: "signals", now: 9_000 + 60_000 }), true, "on schedule");
    assert.equal(opsDue({ ...base, everyS: 0, source: "signals" }), false);
  });
});

describe("AlertMonitor", () => {
  it("publishes the level, logs each change and calms down after quiet stretches", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "alert-monitor-"));
    try {
      const db = openDb(dir);
      let traffic: TrafficSignals = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0 };
      const t0 = Date.now();
      const m = new AlertMonitor(db, () => traffic, { now: t0, cooldownMs: 1000 });
      assert.equal(m.assess(t0).level, "calm");

      traffic = { ...traffic, login_failures: 12 };
      const up = m.assess(t0 + 100);
      assert.equal(up.level, "elevated");
      assert.equal(up.source, "signals");
      assert.equal(readAssessment(db).level, "elevated", "published for the worker");

      // the request agent restricting visitors counts too (from the events table)
      for (let i = 0; i < 3; i++) db.prepare("INSERT INTO events (at, level, kind, data) VALUES (?, 'warn', 'client.restricted', '{}')").run(t0 + 150);
      assert.equal(m.assess(t0 + 200).level, "attack");

      traffic = { ...traffic, login_failures: 0 };
      db.prepare("DELETE FROM events WHERE kind = 'client.restricted'").run();
      assert.equal(m.assess(t0 + 300).level, "attack", "cooling down");
      assert.ok(m.current.steps_down_at, "says when it will step down");
      assert.equal(m.assess(t0 + 1300).level, "elevated");
      assert.equal(m.assess(t0 + 2300).level, "calm");

      const changes = db.prepare("SELECT data FROM events WHERE kind = 'alert.level' ORDER BY id").all() as { data: string }[];
      assert.deepEqual(changes.map((c) => JSON.parse(c.data).to), ["elevated", "attack", "elevated", "calm"]);
      assert.deepEqual(JSON.parse(changes[0].data).why, ["12 password guesses"]);

      // an operator's hold, then the end of it
      writeHold(db, "pin", { level: "attack", until: t0 + 10_000, by: "operator", reason: "drill" }, t0);
      const held = m.assess(t0 + 2400);
      assert.deepEqual([held.level, held.source], ["attack", "operator"]);
      writeHold(db, "pin", null);
      assert.equal(m.assess(t0 + 2500).level, "calm");
      const last = JSON.parse((db.prepare("SELECT data FROM events WHERE kind = 'alert.level' ORDER BY id DESC LIMIT 1").get() as { data: string }).data);
      assert.deepEqual(last.why, ["the operator's hold ended"]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a raised level across a restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "alert-restart-"));
    try {
      const db = openDb(dir);
      const t0 = Date.now();
      const first = new AlertMonitor(db, () => ({ probes: 300, probers: 1, api_404: 0, rate_limited: 0, login_failures: 0 }), { now: t0 });
      assert.equal(first.assess(t0).level, "attack");
      const second = new AlertMonitor(db, () => ({ probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0 }), { now: t0 + 1000 });
      assert.equal(second.current.level, "attack");
      assert.equal(second.assess(t0 + 1000).level, "attack", "an attacker gains nothing by making the gateway restart");
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("models.json levels", () => {
  const site = (models: unknown) => {
    const dir = mkdtempSync(path.join(tmpdir(), "alert-site-"));
    writeFileSync(path.join(dir, "APP.md"), "# test app\n");
    writeFileSync(
      path.join(dir, "app.json"),
      JSON.stringify({ name: "t", max_turns: 4, routes: [{ match: "POST /api/a" }, { match: "* /api/*" }], egress: [] }),
    );
    writeFileSync(path.join(dir, "models.json"), JSON.stringify(models));
    return dir;
  };
  const base = { default: { model: "small-1", effort: "low", advisor_model: "big-1" }, ops: { model: "big-1" }, routes: { "POST /api/a": { advisor_model: null } } };

  it("puts each level's settings over every route's", () => {
    const dir = site({ ...base, levels: { elevated: { model: "mid-1", effort: "medium", ops_every_s: 120 }, attack: { model: "big-1", advisor_model: null } } });
    try {
      const { app } = loadApp(dir);
      const a = app.routes[0];
      assert.deepEqual(levelSettings(app, a, "calm"), { model: "small-1", effort: "low", advisor_model: null, fallback_model: null });
      // the level sets no advisor: the route's own (none) stays
      assert.deepEqual(levelSettings(app, a, "elevated"), { model: "mid-1", effort: "medium", advisor_model: null, fallback_model: null });
      assert.deepEqual(levelSettings(app, null, "elevated"), { model: "mid-1", effort: "medium", advisor_model: "big-1", fallback_model: null });
      assert.deepEqual(levelSettings(app, null, "attack"), { model: "big-1", effort: "low", advisor_model: null, fallback_model: null });
      assert.equal(app.levels?.elevated?.ops_every_s, 120);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never makes a route weaker: its own model stays, effort only goes up", () => {
    const dir = site({
      default: { model: "small-1", effort: "low" },
      ops: { model: "big-1" },
      routes: { "POST /api/a": { model: "big-1", effort: "high", advisor_model: null } },
      levels: { elevated: { model: "mid-1", effort: "medium", advisor_model: "big-1" }, attack: { model: "big-1", effort: "max" } },
    });
    try {
      const { app } = loadApp(dir);
      const money = app.routes[0];
      assert.deepEqual(levelSettings(app, money, "elevated"), { model: "big-1", effort: "high", advisor_model: null, fallback_model: null });
      assert.deepEqual(levelSettings(app, money, "attack"), { model: "big-1", effort: "max", advisor_model: null, fallback_model: null });
      assert.deepEqual(levelSettings(app, app.routes[1], "elevated"), { model: "mid-1", effort: "medium", advisor_model: "big-1", fallback_model: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses unknown levels, bad cadences and a fallback equal to the model", () => {
    for (const [levels, msg] of [
      [{ calm: { model: "x-1" } }, /levels\.calm: no such level/],
      [{ red: {} }, /levels\.red: no such level/],
      [{ attack: { ops_every_s: 5 } }, /ops_every_s: integer 15\.\.3600/],
      [{ attack: { temperature: 1 } }, /levels\.attack\.temperature: unknown setting/],
      [{ attack: { model: "big-1", fallback_model: "big-1" } }, /model and fallback_model would both be big-1/],
    ] as [unknown, RegExp][]) {
      const dir = site({ ...base, levels });
      try {
        assert.throws(() => loadApp(dir), msg);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    // the default profile too (unrouted requests, warm spares), not only the routes
    const dir = site({ ...base, default: { ...base.default, fallback_model: "mid-1" }, routes: { "POST /api/a": { fallback_model: null }, "* /api/*": { fallback_model: null } }, levels: { elevated: { model: "mid-1" } } });
    try {
      assert.throws(() => loadApp(dir), /levels\.elevated: by default its model and fallback_model would both be mid-1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the shipped site/models.json loads, with both levels", () => {
    const { app } = loadApp(path.resolve(import.meta.dirname, "../site"));
    assert.ok(app.levels?.elevated?.model && app.levels?.attack?.model);
    assert.notEqual(levelSettings(app, null, "attack").model, levelSettings(app, null, "calm").model);
  });
});

describe("IA_ALERT_SCALE: a launch's crowd isn't an attack", () => {
  it("reads the setting: 1 unless it is a number from 1 up, at most 100", () => {
    assert.equal(alertScale(undefined), 1);
    assert.equal(alertScale(""), 1);
    assert.equal(alertScale("abc"), 1);
    assert.equal(alertScale("0.5"), 1); // never more sensitive than shipped
    assert.equal(alertScale("5"), 5);
    assert.equal(alertScale("2.5"), 2.5);
    assert.equal(alertScale("1000"), 100);
  });

  it("is off by default: the shipped thresholds", () => {
    assert.equal(RULES.find((r) => r.key === "restricted")?.elevated, 1);
    assert.equal(RULES.find((r) => r.key === "probes")?.attack, 200);
  });

  it("scales what counts a crowd, never the proofs", () => {
    const s = scaleRules(RULES, 5);
    const at = (k: keyof Signals) => s.find((r) => r.key === k);
    assert.deepEqual([at("restricted")?.elevated, at("restricted")?.attack], [5, 15]);
    assert.deepEqual([at("probes")?.elevated, at("probes")?.attack], [100, 1000]);
    assert.deepEqual([at("login_failures")?.elevated, at("duress")?.elevated], [50, 10]);
    for (const k of ["canaries", "tripped", "banned"] as const) assert.deepEqual(at(k), RULES.find((r) => r.key === k));
    // rounds up: 2.5 x 3 attack thresholds is 8, not 7.5
    assert.equal(scaleRules(RULES, 2.5).find((r) => r.key === "restricted")?.attack, 8);
  });
});
