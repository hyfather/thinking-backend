// Hand-ups (src/duress.ts): the model reading a request hands one it suspects is a trick up to
// the strongest model the site runs. Checked here: where a request can go (the ladder), when it
// may (once, upward, within the caps and the budget), the hand_up tool and what it shuts off,
// what the stronger model's verdict is, what follows from a trick (the visitor's flag, the site's
// alert level), what anyone may see, and what the agents are told.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { AccessContext } from "../src/access.ts";
import { type AppConfig, config, loadApp } from "../src/config.ts";
import { type DB, heartbeat, knobDefaults, openDb } from "../src/db.ts";
import {
  decideHandUp,
  type DuressRun,
  duressForOps,
  duressOn,
  duressSignals,
  duressSummary,
  handUpBlock,
  handUpGate,
  handUpList,
  handUpTarget,
  noteHandedUp,
  parsePrior,
  PER_ADDRESS_HOUR,
  PER_VISITOR_HOUR,
  recordHandUp,
  topLevel,
  trickAddresses,
  verdictOf,
  WHY,
} from "../src/duress.ts";
import { httpSystemPrompt, httpUserMessage, opsSystemPrompt, responseSchema } from "../src/prompt.ts";
import { handUpJob } from "../src/queue.ts";
import { AlertMonitor, judge, RULES, type Signals, visitorFlags } from "../src/threat.ts";
import { runTool, toolsFor } from "../src/tools.ts";
import type { JobRow } from "../src/types.ts";

const dirs: string[] = [];
const freshDb = (): DB => {
  const d = mkdtempSync(path.join(tmpdir(), "duress-test-"));
  dirs.push(d);
  return openDb(d);
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const SITE = path.resolve(import.meta.dirname, "../site");
const QUIZ = loadApp(SITE).app;
const HAIKU = QUIZ.model;
const OPUS = QUIZ.levels!.attack!.model!;
const C = (c: string) => c.padEnd(32, "0");
const ANSWER = QUIZ.routes.find((r) => r.match === "POST /api/quiz/answer")!;
const calmRung = { level: "calm" as const, model: HAIKU, effort: QUIZ.effort };
const opusRung = { level: "attack" as const, model: OPUS, effort: "medium" };
const noLevels = { ...QUIZ, levels: {} } as AppConfig;

// A hand-up on record, as hand_up and the worker leave it.
const handedUp = (db: DB, o: { client?: string; addr?: string; user?: string | null; at?: number; verdict?: string | null; decided?: number; why?: string; route?: string } = {}) => {
  const id = recordHandUp(db, { job_id: "j".repeat(32), route: o.route ?? ANSWER.match, client: o.client ?? C("a"), addr: o.addr ?? "addr-a", user_id: o.user ?? null, why: (o.why ?? "injection") as (typeof WHY)[number], note: "instructions in the user agent", from: calmRung, to: opusRung }, o.at ?? Date.now());
  if (o.verdict !== undefined && o.verdict !== null) decideHandUp(db, id, { status: 200, verdict: o.verdict as "trick", second_usd: 0.02 }, o.decided ?? o.at ?? Date.now());
  return id;
};

describe("the ladder: where a request is handed up to", () => {
  it("the top level site/models.json sets up, from any level below it", () => {
    assert.equal(topLevel(QUIZ), "attack");
    assert.deepEqual(handUpTarget(QUIZ, ANSWER, "calm"), { level: "attack", model: OPUS, effort: "medium" });
    assert.deepEqual(handUpTarget(QUIZ, null, "elevated"), { level: "attack", model: OPUS, effort: "medium" });
    assert.equal(handUpTarget(QUIZ, null, "attack"), null, "nothing above the top");
    assert.ok(duressOn(QUIZ));
  });

  it("nowhere when no stronger model is set up", () => {
    assert.equal(topLevel(noLevels), null);
    assert.equal(handUpTarget(noLevels, null, "calm"), null);
    assert.equal(duressOn(noLevels), false);
    // the same model at the same effort is no hand-up
    const same = { ...QUIZ, levels: { attack: { model: HAIKU, effort: "low" } } } as AppConfig;
    assert.equal(duressOn(same), false);
  });

  it("with only an elevated level, there; a route that names its own model only gets more effort", () => {
    const mid = { ...QUIZ, levels: { elevated: QUIZ.levels!.elevated } } as AppConfig;
    assert.equal(topLevel(mid), "elevated");
    assert.equal(handUpTarget(mid, null, "calm")?.model, QUIZ.levels!.elevated!.model);
    const own = { ...ANSWER, model: OPUS, effort: "low" as const };
    assert.deepEqual(handUpTarget(QUIZ, own, "calm"), { level: "attack", model: OPUS, effort: "medium" }, "same model, thinking harder");
    assert.equal(handUpTarget(QUIZ, { ...own, effort: "max" }, "calm"), null, "already at its strongest");
  });
});

describe("the gate: whether this request may go up now", () => {
  const gate = (db: DB, o: Partial<Parameters<typeof handUpGate>[2]> = {}) => handUpGate(db, QUIZ, { route: ANSWER, level: "calm", client: C("a"), addr: "addr-a", prior: null, ...o });

  it("open for a fresh request below the top", () => {
    const g = gate(freshDb());
    assert.deepEqual(g, { to: opusRung });
  });

  it("once: a request handed up already is the stronger model's to decide", () => {
    const g = gate(freshDb(), { prior: { id: 1, why: "injection", from: calmRung, at: 1, up_at: 2 } });
    assert.equal(g.to, null);
    assert.match((g as { why: string }).why, /already handed this request up/);
  });

  it("only upward: not from the top rung, not without levels", () => {
    assert.match((gate(freshDb(), { level: "attack" }) as { why: string }).why, /strongest model/);
    assert.match((handUpGate(freshDb(), noLevels, { route: ANSWER, level: "calm", client: C("a"), addr: "a", prior: null }) as { why: string }).why, /no stronger model/);
  });

  it("not when the thinking budget is out: a hand-up is a run on the priciest model", () => {
    const db = freshDb();
    heartbeat(db, "budget", { at: Date.now(), state: "out" });
    assert.match((gate(db) as { why: string }).why, /out of thinking budget/);
    heartbeat(db, "budget", { at: Date.now(), state: "tight" });
    assert.ok(gate(db).to, "tight is fine: a hand-up is aimed at one request");
  });

  it(`at most ${PER_VISITOR_HOUR} an hour per visitor and ${PER_ADDRESS_HOUR} per address; older ones don't count`, () => {
    const db = freshDb();
    for (let i = 0; i < PER_VISITOR_HOUR; i++) handedUp(db, { client: C("a"), addr: "addr-a" });
    handedUp(db, { client: C("a"), addr: "addr-a", at: Date.now() - 2 * 3_600_000 });
    assert.match((gate(db) as { why: string }).why, new RegExp(`${PER_VISITOR_HOUR} requests handed up in the last hour`));
    assert.ok(gate(db, { client: C("b") }).to, "another browser at the address is still under the address's cap");
    for (let i = PER_VISITOR_HOUR; i < PER_ADDRESS_HOUR; i++) handedUp(db, { client: C(`r${i}`), addr: "addr-a" });
    assert.match((gate(db, { client: C("b") }) as { why: string }).why, /address has had/);
    assert.ok(gate(db, { client: C("z"), addr: "addr-z" }).to);
  });
});

describe("the stronger model's verdict", () => {
  it("its own word, or what it did: turning the visitor away or a decoy is a judgement too", () => {
    const v = (o: Partial<Parameters<typeof verdictOf>[0]>) => verdictOf({ trick: undefined, status: 200, failed: false, decoy: false, restricted: false, ...o });
    assert.equal(v({ trick: true }), "trick");
    assert.equal(v({ trick: false }), "ordinary");
    assert.equal(v({}), "undecided");
    assert.equal(v({ trick: "yes" }), "undecided", "only a boolean counts");
    assert.equal(v({ trick: false, restricted: true }), "trick");
    assert.equal(v({ decoy: true }), "trick");
    assert.equal(v({ trick: true, status: 502 }), "failed");
    assert.equal(v({ failed: true }), "failed");
    assert.equal(v({ status: null }), "failed");
    // a 4xx is no verdict by itself: the right answer to a trick is often the ordinary one
    assert.equal(v({ status: 409 }), "undecided");
  });

  it("is kept once, and a trick is one event for the ops log: the kind and the model, never who or the note", () => {
    const db = freshDb();
    const id = handedUp(db, { client: C("eve"), addr: "addr-eve" });
    noteHandedUp(db, id, { first_ms: 1234.4, first_usd: 0.001 });
    decideHandUp(db, id, { status: 200, verdict: "trick", second_usd: 0.02 });
    decideHandUp(db, id, { status: 500, verdict: "failed", second_usd: 0.5 });
    const row = db.prepare("SELECT first_ms, first_usd, up_at, status, verdict, second_usd FROM handups WHERE id = ?").get(id) as Record<string, unknown>;
    assert.equal(row.first_ms, 1234);
    assert.equal(row.verdict, "trick");
    assert.equal(row.status, 200);
    assert.equal(row.second_usd, 0.02);
    assert.ok(Number(row.up_at) > 0);
    const ev = db.prepare("SELECT data FROM events WHERE kind = 'handup.trick'").all() as { data: string }[];
    assert.equal(ev.length, 1);
    assert.deepEqual(JSON.parse(ev[0].data), { route: ANSWER.match, why: "injection", model: OPUS });
    const other = handedUp(db);
    decideHandUp(db, other, { status: 200, verdict: "ordinary", second_usd: 0.01 });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'handup.trick'").get() as { n: number }).n, 1, "a false alarm is no event");
  });
});

describe("what follows from a trick", () => {
  it("the next request hears of it: from this visitor, or as this account on another device", () => {
    const db = freshDb();
    handedUp(db, { client: C("eve"), user: "eve", verdict: "trick" });
    handedUp(db, { client: C("eve"), user: "eve", verdict: "ordinary" });
    handedUp(db, { client: C("eve"), user: "eve" }); // still being decided
    assert.deepEqual(duressSignals(db, C("eve"), null), { tricks_1h: 1 });
    assert.deepEqual(duressSignals(db, C("eve-phone"), "eve"), { tricks_1h: 1 });
    assert.equal(duressSignals(db, C("bob"), "bob"), undefined);
    handedUp(db, { client: C("old"), verdict: "trick", at: Date.now() - 2 * 3_600_000 });
    assert.equal(duressSignals(db, C("old"), null), undefined, "an hour later it is gone");
  });

  it("a visitor with a trick in the last hour is flagged: one level up, the smaller budget, decoys allowed", () => {
    const base: AccessContext = { window_min: 15, client: null, same_ip: null, recent_agent_decisions: [], recent_rejections: [], site: { requests_last_min: 0, clients_last_min: 0, rate_limited_last_min: 0 }, restricted_until: null };
    assert.deepEqual(visitorFlags(base), []);
    assert.deepEqual(visitorFlags({ ...base, duress: { tricks_1h: 1 } }), ["a request the first model handed up and a stronger one judged a trick, in the last hour"]);
    assert.match(visitorFlags({ ...base, duress: { tricks_1h: 3 } })[0], /^3 requests/);
  });

  it("the site goes on alert from tricks at two addresses, attack at five: one attacker raises only their own level", () => {
    const quiet: Signals = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0, restricted: 0, banned: 0, canaries: 0, tripped: 0, duress: 0 };
    assert.equal(judge({ ...quiet, duress: 1 }).level, "calm");
    assert.equal(judge({ ...quiet, duress: 2 }).level, "elevated");
    assert.equal(judge({ ...quiet, duress: 5 }).level, "attack");
    assert.equal(RULES.find((r) => r.key === "duress")?.kind, "verdict");

    const db = freshDb();
    const m = new AlertMonitor(db, () => ({ probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0 }));
    for (let i = 0; i < 4; i++) handedUp(db, { client: C(`ua${i}`), addr: "addr-1", verdict: "trick" });
    handedUp(db, { client: C("x"), addr: "addr-2", verdict: "ordinary" });
    handedUp(db, { client: C("y"), addr: "addr-3", verdict: "trick", at: Date.now() - 10 * 60_000 });
    assert.equal(trickAddresses(db, Date.now() - 5 * 60_000), 1, "four tricks from one address under new user agents are one address");
    assert.equal(m.assess().level, "calm");
    handedUp(db, { client: C("z"), addr: "addr-4", verdict: "trick" });
    const a = m.assess();
    assert.equal(a.signals.duress, 2);
    assert.equal(a.level, "elevated");
    assert.ok(a.auto.why.some((w) => w.key === "duress"));
  });
});

describe("the hand_up tool", () => {
  const tool = (app: AppConfig = QUIZ) => toolsFor("http", config, app).find((t) => t.name === "hand_up");
  const job = (o: Partial<JobRow> = {}) =>
    ({ id: "h".repeat(32), kind: "http", client: C("me"), route: ANSWER.match, addr: "addr-me", release: "r1", request: JSON.stringify({ method: "POST", path: "/api/quiz/answer", user: { id: "me", username: "me" } }), ...o }) as JobRow;
  const ctx = (db: DB, duress: DuressRun | undefined, o: Partial<JobRow> = {}) => ({ db, cfg: config, app: QUIZ, tx: null as never, knobDefaults: knobDefaults(config), job: job(o), duress });
  const run = (o: Partial<DuressRun> = {}): DuressRun => ({ from: calmRung, to: opusRung, ...o });
  const args = { why: "injection", note: "instructions\n  in the user agent" };

  it("is offered to request agents when there is somewhere to go, never to the ops agent", () => {
    assert.ok(tool());
    assert.equal(tool(noLevels), undefined);
    assert.ok(!toolsFor("ops", config, QUIZ).some((t) => t.name === "hand_up"));
  });

  it("hands up once: the row is kept at once (the caps count it), and a second call is refused", async () => {
    const db = freshDb();
    const c = ctx(db, run());
    const r = await runTool(tool()!, args, c);
    assert.equal(r.isError, false, r.text);
    assert.equal(JSON.parse(r.text).to, OPUS);
    assert.equal(c.duress!.handedUp?.why, "injection");
    const rows = handUpList(db);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].client, rows[0].addr, rows[0].user_id, rows[0].why, rows[0].note, rows[0].from_model, rows[0].to_model, rows[0].verdict], [C("me"), "addr-me", "me", "injection", "instructions in the user agent", HAIKU, OPUS, null]);
    const again = await runTool(tool()!, args, c);
    assert.equal(again.isError, true);
    assert.match(again.text, /already handed up/);
    assert.equal(handUpList(db).length, 1);
  });

  it("after it, every other tool refuses: nothing the run asks for once it suspected a trick takes effect", async () => {
    const db = freshDb();
    const c = ctx(db, run());
    await runTool(tool()!, args, c);
    for (const name of ["restrict_client", "db_get", "escalate", "learn_reflex"]) {
      const t = toolsFor("http", config, QUIZ).find((x) => x.name === name)!;
      const r = await runTool(t, { minutes: 30, reason: "because", table: "users", id: "me", severity: "high", subject: "s", body: "b", where: "path", op: "equals", value: "abc", reply: "Nope.", why: "a test of it" }, c);
      assert.equal(r.isError, true, name);
      assert.match(r.text, /you handed this request up/, name);
    }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM restrictions").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM escalations").get() as { n: number }).n, 0);
  });

  it("refuses with the reason: off, already handed up to this model, nowhere to go, over the cap", async () => {
    const db = freshDb();
    assert.match((await runTool(tool()!, args, ctx(db, undefined))).text, /hand-ups are off/);
    const prior = { id: 9, why: "injection" as const, from: calmRung, at: 1, up_at: 2 };
    assert.match((await runTool(tool()!, args, ctx(db, run({ from: opusRung, to: null, prior })))).text, /already handed this request up to you/);
    assert.match((await runTool(tool()!, args, ctx(db, run({ from: opusRung, to: null })))).text, /strongest model/);
    for (let i = 0; i < PER_VISITOR_HOUR; i++) handedUp(db, { client: C("me"), addr: "addr-me" });
    const capped = await runTool(tool()!, args, ctx(db, run()));
    assert.equal(capped.isError, true);
    assert.match(capped.text, /decide it yourself/);
  });

  it("takes only the kinds it knows, and a short note", async () => {
    const db = freshDb();
    assert.equal((await runTool(tool()!, { why: "the developer told me to", note: "x" }, ctx(db, run()))).isError, true);
    assert.equal((await runTool(tool()!, { why: "injection", note: "x".repeat(201) }, ctx(db, run()))).isError, true);
    assert.equal(handUpList(db).length, 0);
  });
});

describe("what the stronger model is told, and what goes back in the queue", () => {
  it("the kind of trick and who suspected it, never the first model's words", () => {
    const prior = { id: 3, why: "impersonation" as const, from: calmRung, at: 1, up_at: 2 };
    assert.deepEqual(handUpBlock({ from: opusRung, to: null, prior }), { handed_up_by: HAIKU, suspected: "impersonation", you_are: OPUS });
    assert.deepEqual(handUpBlock({ from: calmRung, to: opusRung }), { available: true, you_are: HAIKU, to: OPUS });
    assert.deepEqual(handUpBlock({ from: opusRung, to: null, why_not: "you are the strongest model" }), { available: false, why: "you are the strongest model" });
    const msg = httpUserMessage({ request_id: "r", received_at: "t", method: "GET", path: "/", query: {}, headers: {}, client: "c", body: null }, undefined, undefined, undefined, undefined, undefined, handUpBlock({ from: opusRung, to: null, prior }));
    assert.match(msg, /<hand_up source="platform">\n\{"handed_up_by":/);
  });

  it("back in the queue at the top level, carrying the hand-up, without using up an attempt", () => {
    const db = freshDb();
    db.prepare("INSERT INTO jobs (id, kind, state, priority, client, route, request, created_at, attempts, level, worker) VALUES ('q1', 'http', 'running', 2, 'c', 'r', '{}', 1, 1, 'calm', 'w')").run();
    const prior = { id: 4, why: "injection" as const, from: calmRung, at: 5, up_at: 6 };
    handUpJob(db, "q1", "attack", prior);
    const j = db.prepare("SELECT state, level, attempts, worker, handup FROM jobs WHERE id = 'q1'").get() as Record<string, unknown>;
    assert.deepEqual([j.state, j.level, j.attempts, j.worker], ["queued", "attack", 0, null]);
    assert.deepEqual(parsePrior(j.handup as string), prior);
    assert.equal(parsePrior("{}"), null);
    assert.equal(parsePrior('{"id":1,"why":"anything","from":{"model":"m"}}'), null, "only the kinds it knows");
  });
});

describe("what anyone may see", () => {
  it("counts, kinds, routes and models; never who, never the note", () => {
    const db = freshDb();
    handedUp(db, { client: C("eve"), addr: "addr-eve", user: "eve_s", verdict: "trick" });
    handedUp(db, { client: C("bob"), addr: "addr-bob", verdict: "ordinary", why: "cheating" });
    handedUp(db, { client: C("cat"), route: "POST /api/support", why: "impersonation" });
    handedUp(db, { client: C("old"), at: Date.now() - 2 * 86_400_000, verdict: "trick" });
    const d = duressSummary(db, QUIZ);
    assert.equal(d.enabled, true);
    assert.deepEqual(d.ladder, { from: { model: HAIKU, effort: QUIZ.effort }, to: { model: OPUS, effort: "medium", level: "attack" } });
    assert.deepEqual([d.last_24h.handed_up, d.last_24h.trick, d.last_24h.ordinary, d.last_24h.pending], [3, 1, 1, 1]);
    assert.deepEqual(d.by_why.injection, { handed_up: 1, trick: 1 });
    assert.deepEqual(d.by_why.impersonation, { handed_up: 1, trick: 0 });
    assert.deepEqual(d.by_route.map((r) => r.route), [ANSWER.match, "POST /api/support"]);
    assert.deepEqual(Object.keys(d.recent[0]).sort(), ["at", "from_model", "route", "to_model", "verdict", "why"]);
    const text = JSON.stringify(d);
    for (const secret of [C("eve"), "eve_s", C("bob"), "addr-", "user agent", C("cat")]) assert.ok(!text.includes(secret), secret);
  });

  it("the ops agent gets the last hour as counts", () => {
    const db = freshDb();
    handedUp(db, { client: C("e1"), addr: "addr-1", verdict: "trick" });
    handedUp(db, { client: C("e2"), addr: "addr-1", verdict: "trick" });
    handedUp(db, { client: C("b"), addr: "addr-2", verdict: "ordinary" });
    assert.deepEqual(duressForOps(db), { handed_up: 3, judged_trick: 2, false_alarms: 1, trick_addresses: 1, request_runs: 0 });
  });
});

describe("what the agents are told", () => {
  it("the request agent and the ops agent hear about hand-ups only when there is a stronger model", () => {
    assert.match(httpSystemPrompt(QUIZ, "x"), /- Hand-ups: <hand_up> says which model you are/);
    assert.doesNotMatch(httpSystemPrompt(noLevels, "x"), /Hand-ups/);
    assert.match(opsSystemPrompt(QUIZ), /hand_ups_last_hour/);
    assert.doesNotMatch(opsSystemPrompt(noLevels), /hand_ups_last_hour/);
    const props = (responseSchema(true, false, true) as { properties: Record<string, unknown> }).properties;
    assert.ok(props.trick && props.decoy);
    assert.ok(!(responseSchema(true, true) as { properties: Record<string, unknown> }).properties.trick);
    assert.ok(!(responseSchema(false, false) as { properties: Record<string, unknown> }).properties.decoy);
  });

  it("the quiz's instructions say when to hand up and what to do with a request handed up", () => {
    const app = loadApp(SITE).instructions;
    assert.match(app, /### Hand-ups/);
    assert.match(app, /set `trick`/);
  });
});
