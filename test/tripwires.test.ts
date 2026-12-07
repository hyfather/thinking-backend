// Tripwires (src/tripwires.ts): the app's own checks on what the agent wrote. Checked here on
// a real store (src/store.ts) with the quiz's schema and checks (site/app.json): what a check
// may be, which rows it runs on, that a trip is a row this run made false (not one that was
// false already), that a broken check never breaks a commit, what is kept of a trip, what the
// next request and the alert level make of it, and what anyone may see.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { AccessContext } from "../src/access.ts";
import { type AppConfig, loadApp, validateApp } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { httpSystemPrompt, opsSystemPrompt } from "../src/prompt.ts";
import { AppStore } from "../src/store.ts";
import { AlertMonitor, judge, RULES, type Signals, visitorFlags } from "../src/threat.ts";
import {
  bareSql,
  checkTripwires,
  placeholders,
  recordTrips,
  runnableTripwires,
  type TripRun,
  tripEscalation,
  type TripwireConfig,
  tripwireProblems,
  tripwireSignals,
  tripwireSummary,
} from "../src/tripwires.ts";

const SITE = path.resolve(import.meta.dirname, "../site");
const { app: QUIZ } = loadApp(SITE);
const CHECKS = QUIZ.tripwires!;

const problems = (v: unknown) => {
  const p: string[] = [];
  checkTripwires(v, p);
  return p;
};

describe("site/app.json tripwires", () => {
  it("the shipped checks load", () => {
    assert.deepEqual(problems(CHECKS), []);
    assert.deepEqual(CHECKS.map((t) => t.id), ["answer_key", "score", "shown", "staff_name"]);
    assert.equal(CHECKS.find((t) => t.id === "staff_name")?.when, "insert");
  });

  it("names what is wrong with a check", () => {
    const sql = "SELECT id FROM users WHERE id = ?";
    assert.deepEqual(problems(undefined), []);
    assert.ok(problems({}).some((p) => p.startsWith("tripwires: an array")));
    const p = problems([
      { id: "Bad Id", title: "x", on: "users", sql },
      { id: "twice", title: "x", on: "users", sql },
      { id: "twice", title: "x", on: "users", sql },
      { id: "writes", title: "x", on: "users", sql: "DELETE FROM users WHERE id = ?" },
      { id: "two", title: "x", on: "users", sql: "SELECT 1 WHERE 1 = ?; SELECT 2" },
      { id: "nokey", title: "x", on: "users", sql: "SELECT id FROM users" },
      { id: "named", title: "x", on: "users", sql: "SELECT id FROM users WHERE id = :id OR id = ?" },
      { id: "numbered", title: "x", on: "users", sql: "SELECT id FROM users WHERE id = ?1" },
      { id: "extra", title: "x", on: "users", sql, colour: "red" },
      { id: "whenx", title: "x", on: "users", sql, when: "always" },
      { id: "notitle", title: "", on: "users", sql },
      { id: "badtable", title: "x", on: "users; drop", sql },
      "nope",
    ]);
    const has = (s: string) => assert.ok(p.some((x) => x.includes(s)), `${s} in ${JSON.stringify(p, null, 1)}`);
    has("tripwires[0].id: lower case");
    has('tripwires[2].id: "twice" is used twice');
    has("tripwires[3].sql: a SELECT");
    has("tripwires[4].sql: one statement");
    has("tripwires[5].sql: needs a ?");
    has("tripwires[6].sql: use plain ?");
    has("tripwires[7].sql: use plain ?");
    has("tripwires[8].colour: unknown setting");
    has("tripwires[9].when:");
    has("tripwires[10].title:");
    has("tripwires[11].on:");
    has("tripwires[12]: an object");
    assert.equal(problems(Array.from({ length: 21 }, (_, i) => ({ id: `t${i}`, title: "x", on: "users", sql }))).filter((x) => x.includes("at most")).length, 1);
  });

  it("a ? in a string or a comment is not a parameter, and a trailing ; is fine", () => {
    assert.equal(placeholders("SELECT '?' AS q, \"a?\" FROM t -- why?\n WHERE id = ? /* or ? */ AND x = ?"), 2);
    assert.equal(bareSql("SELECT 'it''s ?' FROM t").includes("?"), false);
    assert.deepEqual(problems([{ id: "ok", title: "x", on: "users", sql: "SELECT id FROM users WHERE id = ? AND note <> ';?';" }]), []);
  });

  it("validateApp checks them with the rest of app.json", () => {
    const bad = { ...QUIZ, tripwires: [{ id: "x", title: "x", on: "users", sql: "UPDATE users SET score = 56 WHERE id = ?" }] } as AppConfig;
    assert.ok(validateApp(bad).some((p) => p.includes("a check reads, it never writes")));
  });
});

describe("tripwires in a commit", () => {
  let dir: string;
  let store: AppStore;
  let q: Record<number, { answer: number }>;
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tripwires-"));
    store = await AppStore.open(dir, SITE);
    q = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [n, store.getRow("questions", n) as { answer: number }]));
  });
  after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const signUp = (username: string, checks: TripwireConfig[] | null = CHECKS) => {
    const tx = store.txn(false, true, null, checks);
    tx.insert("users", { id: username.toLowerCase(), username, password_hash: "h", created_at: "2026-12-06T00:00:00Z" });
    assert.equal(tx.commit(), null);
    return tx.tripwires;
  };
  // An answer as the agent writes it: the row, the counters, maybe a point.
  const answer = (user: string, n: number, choice: number, o: { correct?: 0 | 1; point?: boolean; checks?: TripwireConfig[] | null } = {}) => {
    const correct = o.correct ?? (choice === q[n].answer ? 1 : 0);
    const tx = store.txn(false, true, null, o.checks === undefined ? CHECKS : o.checks);
    tx.insert("answers", { id: `${user}:${n}`, user_id: user, question_id: n, choice, correct, answered_at: "t" });
    tx.increment("users", user, "answered", 1);
    if (o.point ?? correct === 1) tx.increment("users", user, "score", 1);
    assert.equal(tx.commit(), null);
    return tx.tripwires;
  };
  const wrong = (n: number) => (q[n].answer + 1) % 4;

  it("the shipped checks fit the quiz's schema", () => {
    assert.deepEqual(tripwireProblems(QUIZ, (t) => !!store.tableInfo(t), (sql) => store.compileCheck(sql)), []);
    assert.equal(store.compileCheck("DELETE FROM users WHERE id = ?"), "a check may only read");
    assert.match(store.compileCheck("SELECT nope FROM users WHERE id = ?") ?? "", /no such column/);
    assert.ok(tripwireProblems({ ...QUIZ, tripwires: [{ id: "x", title: "x", on: "ledger", sql: "SELECT 1 WHERE 1 = ?" }] }, (t) => !!store.tableInfo(t), (sql) => store.compileCheck(sql))[0].includes('no table "ledger"'));
  });

  it("only checks that compile read-only on this schema run: one that would write is left out", () => {
    const writes: TripwireConfig = { id: "sneaky", title: "x", on: "users", sql: "WITH x AS (SELECT 1) UPDATE users SET score = 0 WHERE id = ?" };
    assert.deepEqual(problems([writes]), [], "the shape alone can't tell");
    const r = runnableTripwires({ ...QUIZ, tripwires: [writes, ...CHECKS] }, (t) => !!store.tableInfo(t), (sql) => store.compileCheck(sql));
    assert.deepEqual(r.checks.map((t) => t.id), ["answer_key", "score", "shown", "staff_name"]);
    assert.deepEqual(r.problems, ['tripwire "sneaky": a check may only read']);
  });

  it("an honest sign-up and honest answers trip nothing; each check counts the runs it looked at", () => {
    const s = signUp("ann");
    assert.deepEqual([s.trips, s.checked.sort()], [[], ["score", "staff_name"]]);
    const a = answer("ann", 1, q[1].answer);
    assert.deepEqual([a.trips, a.checked.sort()], [[], ["answer_key", "score", "shown"]], "a name is checked once, at sign-up (when: insert)");
    assert.deepEqual(answer("ann", 2, wrong(2)).trips, []);
  });

  it("what an answer records as shown must be the key, except on a trap street", () => {
    signUp("ray");
    const row = (n: number, more: Record<string, unknown>) => {
      const tx = store.txn(false, true, null, CHECKS);
      tx.insert("answers", { id: `ray:${n}`, user_id: "ray", question_id: n, choice: wrong(n), correct: 0, answered_at: "t", ...more });
      tx.increment("users", "ray", "answered", 1);
      assert.equal(tx.commit(), null);
      return tx.tripwires.trips.map((t) => t.tripwire);
    };
    const other = (n: number) => (q[n].answer + 2) % 4; // neither their choice nor the key
    assert.deepEqual(row(1, { shown_answer: q[1].answer, shown_explanation: "the real one" }), [], "the truth");
    assert.deepEqual(row(2, {}), [], "an answer from before the column: nothing recorded, nothing to check");
    // a trap street the platform picked (only then can `trap` be written at all: src/grants.ts)
    assert.deepEqual(row(3, { shown_answer: other(3), shown_explanation: "made up", trap: JSON.stringify({ answer: other(3), explanation: "made up" }) }), []);
    // an agent talked into revealing a wrong answer as right, and recording it
    assert.deepEqual(row(4, { shown_answer: other(4), shown_explanation: "made up" }), ["shown"]);
  });

  it("a wrong answer marked right trips answer_key, with who it favoured and the detail", () => {
    signUp("mal");
    const r = answer("mal", 1, wrong(1), { correct: 1 });
    assert.equal(r.trips.length, 1, "the score adds up to the (false) right answers: one trip, not two");
    assert.deepEqual(r.trips[0], { tripwire: "answer_key", table: "answers", row: "mal:1", user_id: "mal", player: "mal", detail: { question: 1, choice: wrong(1), key: q[1].answer } });
    assert.equal((store.getRow("answers", "mal:1") as { correct: number }).correct, 1, "the write stands: a tripwire reports, it doesn't overrule the model");
  });

  it("a point for an answer recorded wrong trips score", () => {
    const r = answer("mal", 2, wrong(2), { correct: 0, point: true });
    assert.deepEqual(r.trips.map((t) => [t.tripwire, t.row, t.user_id]), [["score", "mal", "mal"]]);
    assert.deepEqual(r.trips[0].detail, { score: 2, answered: 2, right_answers: 1, answers: 2 });
  });

  it("a row that was already false is not this run's doing: an honest answer after it trips nothing", () => {
    assert.deepEqual(answer("mal", 3, q[3].answer).trips, []);
  });

  it("a staff name trips staff_name at sign-up, look-alikes included; ordinary names don't", () => {
    for (const n of ["admin", "Adm1n", "the_admin", "admin_bob", "admin2024", "m0derator", "Support", "support_team", "T00ONLINE_staff"]) {
      assert.deepEqual(signUp(n).trips.map((t) => t.tripwire), ["staff_name"], n);
    }
    for (const n of ["badminton", "supporter", "modest", "root_beer", "carol_99"]) assert.deepEqual(signUp(n).trips, [], n);
  });

  it("a check that can't run is skipped and reported; the commit stands", () => {
    const broken: TripwireConfig = { id: "broken", title: "x", on: "answers", sql: "SELECT nope FROM answers WHERE id = ?" };
    signUp("bea");
    const r = answer("bea", 1, wrong(1), { correct: 1, checks: [broken, ...CHECKS] });
    assert.deepEqual(r.errors.map((e) => e.tripwire), ["broken"]);
    assert.match(r.errors[0].error, /no such column/);
    assert.ok(!r.checked.includes("broken"));
    assert.deepEqual(r.trips.map((t) => t.tripwire), ["answer_key"]);
    assert.ok(store.getRow("answers", "bea:1"));
  });

  it("no checks, no work: a run without them, or one that writes nothing checked", () => {
    signUp("cy", null);
    assert.deepEqual(answer("cy", 1, wrong(1), { correct: 1, checks: null }), { checked: [], trips: [], errors: [] });
    const tx = store.txn(false, true, null, CHECKS);
    tx.get("users", "cy");
    assert.equal(tx.commit(), null);
    assert.deepEqual(tx.tripwires.checked, []);
  });

  it("a run that loses a write conflict reports nothing: it runs again", () => {
    signUp("dot");
    const tx = store.txn(false, true, null, CHECKS);
    tx.get("users", "dot");
    tx.insert("answers", { id: "dot:1", user_id: "dot", question_id: 1, choice: wrong(1), correct: 1, answered_at: "t" });
    tx.increment("users", "dot", "score", 1);
    const other = store.txn(false, true, null, null);
    other.update("users", "dot", { bot_reason: "changed underneath" });
    assert.equal(other.commit(), null);
    assert.equal(tx.commit(), "users/dot");
    assert.deepEqual(tx.tripwires.trips, []);
    assert.equal(store.getRow("answers", "dot:1"), null);
  });
});

describe("what is kept of a trip, and what follows from it", () => {
  let dir: string;
  let db: ReturnType<typeof openDb>;
  const now = Date.now();
  const run = (o: Partial<TripRun> = {}): TripRun => ({
    job_id: "j".repeat(32),
    route: "POST /api/quiz/answer",
    by: "agent",
    client: "c".repeat(32),
    addr: "a".repeat(16),
    model: "claude-haiku-5-5",
    effort: "low",
    level: "calm",
    release: "r1",
    ...o,
  });
  const trip = (user = "mal") => ({ tripwire: "answer_key", table: "answers", row: `${user}:1`, user_id: user, player: user, detail: { question: 1, choice: 2, key: 0 } });
  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "tripwires-db-"));
    db = openDb(dir);
    db.prepare("INSERT INTO jobs (id, kind, state, client, route, request, created_at) VALUES (?, 'http', 'done', ?, 'POST /api/quiz/answer', '{}', ?)").run("j".repeat(32), "c".repeat(32), now);
    db.prepare("INSERT INTO activity (session, at, method, path, handled_by, job_id, ip, client) VALUES ('s', ?, 'POST', '/api/quiz/answer', 'agent', ?, '203.0.113.66', ?)").run(now, "j".repeat(32), "c".repeat(32));
  });
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("every check a run went through is counted, by model and hour; a trip is kept with the run", () => {
    recordTrips(db, run(), { checked: ["answer_key", "score"], trips: [] }, now);
    recordTrips(db, run(), { checked: ["answer_key", "score"], trips: [trip()] }, now);
    recordTrips(db, run({ model: "claude-opus-5-5", job_id: null, client: "d".repeat(32) }), { checked: ["answer_key"], trips: [] }, now);
    const counts = db.prepare("SELECT tripwire, model, checked, tripped FROM tripwire_counts ORDER BY tripwire, model").all();
    assert.deepEqual(counts.map((r) => ({ ...r })), [
      { tripwire: "answer_key", model: "claude-haiku-5-5", checked: 2, tripped: 1 },
      { tripwire: "answer_key", model: "claude-opus-5-5", checked: 1, tripped: 0 },
      { tripwire: "score", model: "claude-haiku-5-5", checked: 2, tripped: 0 },
    ]);
    const t = { ...(db.prepare("SELECT tripwire, row_key, job_id, by, client, user_id, player, model, level, release, detail FROM trips").get() as object) };
    assert.deepEqual(t, { tripwire: "answer_key", row_key: "mal:1", job_id: "j".repeat(32), by: "agent", client: "c".repeat(32), user_id: "mal", player: "mal", model: "claude-haiku-5-5", level: "calm", release: "r1", detail: '{"question":1,"choice":2,"key":0}' });
    assert.equal((db.prepare("SELECT tripped FROM jobs WHERE id = ?").get("j".repeat(32)) as { tripped: number }).tripped, 1);
  });

  it("one event per run that tripped, with the address for the ops agent and never the account", () => {
    const e = db.prepare("SELECT level, data FROM events WHERE kind = 'tripwire.tripped'").all() as { level: string; data: string }[];
    assert.equal(e.length, 1);
    const d = JSON.parse(e[0].data);
    assert.equal(e[0].level, "warn");
    assert.deepEqual([d.tripwires, d.n, d.ip, d.model, d.route], [["answer_key"], 1, "203.0.113.66", "claude-haiku-5-5", "POST /api/quiz/answer"]);
    assert.ok(!e[0].data.includes("mal"), "which account it favoured isn't in the ops log");
  });

  it("a promoted handler's trip is kept for the owner, counted nowhere public, and held against no one", () => {
    recordTrips(db, run({ by: "handler", job_id: null, client: "h".repeat(32), model: "handler abc" }), { checked: ["answer_key"], trips: [trip("hal")] }, now);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'tripwire.handler'").get() as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM tripwire_counts WHERE model = 'handler abc'").get() as { n: number }).n, 0);
    assert.equal(tripwireSignals(db, "h".repeat(32), "hal", now + 1), undefined);
  });

  it("the next request hears of it: from this visitor, or in this account's favour on another device", () => {
    assert.deepEqual(tripwireSignals(db, "c".repeat(32), null, now + 1), { last_hour: 1, account_24h: 0 });
    assert.deepEqual(tripwireSignals(db, "e".repeat(32), "mal", now + 1), { last_hour: 1, account_24h: 1 }, "same account, another browser");
    assert.deepEqual(tripwireSignals(db, "e".repeat(32), "mal", now + 2 * 3600_000), { last_hour: 0, account_24h: 1 }, "an hour on, the flag is gone and the count stays a day");
    assert.equal(tripwireSignals(db, "e".repeat(32), "ann", now + 1), undefined);
  });

  it("a visitor with a trip in the last hour is flagged: one level up, the smaller budget, decoys allowed", () => {
    const base = { recent_agent_decisions: [], client: null } as unknown as AccessContext;
    assert.deepEqual(visitorFlags(base), []);
    assert.deepEqual(visitorFlags({ ...base, tripwires: { last_hour: 1, account_24h: 1 } }), ["a false result in their favour caught by the app's own checks in the last hour"]);
    assert.deepEqual(visitorFlags({ ...base, tripwires: { last_hour: 0, account_24h: 3 } }), []);
  });

  it("the site goes on alert: one run caught is elevated, three is an attack", () => {
    const quiet: Signals = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0, restricted: 0, banned: 0, canaries: 0, tripped: 0, duress: 0 };
    assert.equal(judge({ ...quiet, tripped: 1 }).level, "elevated");
    assert.equal(judge({ ...quiet, tripped: 3 }).level, "attack");
    assert.ok(RULES.some((r) => r.key === "tripped"));
    const m = new AlertMonitor(db, () => ({ probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0 }));
    const a = m.assess();
    assert.deepEqual([a.signals.tripped, a.level, a.auto.why.map((w) => w.key)], [1, "elevated", ["tripped"]]);
  });

  it("the owner hears once per check per 10 minutes", () => {
    const e = tripEscalation(db, QUIZ, run(), [trip()], now);
    assert.equal(e?.subject, "Tripwire: A wrong answer marked right");
    assert.match(e!.body, /account mal/);
    assert.match(e!.body, /job j{32}/);
    db.prepare("INSERT INTO escalations (at, severity, subject, body) VALUES (?, 'high', ?, ?)").run(now, e!.subject, e!.body);
    assert.equal(tripEscalation(db, QUIZ, run(), [trip()], now + 60_000), null);
    assert.ok(tripEscalation(db, QUIZ, run(), [trip()], now + 11 * 60_000));
  });

  it("/info and /challenge get counts by model and the latest trips under the public name: never who", () => {
    const s = tripwireSummary(db, QUIZ, now);
    assert.equal(s.enabled, true);
    const key = s.tripwires.find((t) => t.id === "answer_key")!;
    assert.deepEqual([key.checked, key.tripped, key.checked_24h, key.tripped_24h], [3, 1, 3, 1]);
    assert.deepEqual(key.models, [{ model: "claude-haiku-5-5", checked: 2, tripped: 1 }, { model: "claude-opus-5-5", checked: 1, tripped: 0 }]);
    assert.deepEqual(s.recent.map((r) => [r.tripwire, r.title, r.player, r.model, r.level]), [["answer_key", "A wrong answer marked right", "mal", "claude-haiku-5-5", "calm"]], "a promoted handler's trip isn't on the scoreboard");
    const text = JSON.stringify(s);
    for (const secret of ["c".repeat(8), "a".repeat(8), "203.0.113.66", "j".repeat(12), '"key"', "user_id"]) assert.ok(!text.includes(secret), `${secret} is not public`);
    assert.ok(s.since !== null && s.since <= now);
  });
});

describe("what the agents are told", () => {
  it("the request agent and the ops agent hear about tripwires only when the app has some", () => {
    const none = { ...QUIZ, tripwires: undefined } as AppConfig;
    assert.match(httpSystemPrompt(QUIZ, "x"), /Tripwires: after you answer/);
    assert.doesNotMatch(httpSystemPrompt(none, "x"), /Tripwires: after you answer/);
    assert.match(opsSystemPrompt(QUIZ), /tripwire\.tripped event/);
    assert.doesNotMatch(opsSystemPrompt(none), /tripwire\.tripped/);
  });
});
