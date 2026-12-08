// What a pending request says it is doing (src/progress.ts): the stage, the model, the steps in
// words, and nothing a visitor shouldn't see.
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { levelSettings, loadApp } from "../src/config.ts";
import { jobProgress, jobRun, modelLabel, modelName } from "../src/progress.ts";
import type { TraceStep } from "../src/trace.ts";
import type { JobRow } from "../src/types.ts";

const { app } = loadApp(path.resolve(import.meta.dirname, "../site"));
const CALM = levelSettings(app, null, "calm").model;
const TOP = levelSettings(app, null, "attack").model;
const T0 = 1_000_000;

const job = (over: Partial<JobRow> = {}): JobRow =>
  ({
    id: "a".repeat(32),
    kind: "http",
    state: "running",
    priority: 2,
    client: "c1",
    route: "POST /api/quiz/answer",
    request: JSON.stringify({ method: "POST", path: "/api/quiz/answer", query: {}, headers: {}, body: null }),
    attempts: 1,
    created_at: T0,
    handup: null,
    level: "calm",
    trace: null,
    ...over,
  }) as JobRow;
const opts = (trace: TraceStep[], over = {}) => ({ app, trace, hideSteps: false, ahead: null, engine: "claude", now: T0 + 5000, ...over });
// An error is the platform refusing (the route's grant) unless a result says otherwise.
const REFUSED = JSON.stringify({ error: "POST /api/quiz/answer may only update users rows of the logged-in player (eve)" });
const tool = (name: string, args: unknown, at: number, error = false, turn = 1, result = error ? REFUSED : "{}"): TraceStep => ({ kind: "tool", at, turn, name, args: JSON.stringify(args), result, error, ms: 5 });

describe("job progress", () => {
  it("names models the way a person would", () => {
    assert.equal(modelLabel("claude-haiku-5-5"), "Claude Haiku 5.5");
    assert.equal(modelLabel("claude-opus-5-5-20260101"), "Claude Opus 5.5");
    assert.equal(modelLabel(null), "A model");
    assert.equal(modelName("claude-haiku-5-5"), "Haiku");
    assert.equal(modelName("us.anthropic.claude-opus-5-5-v1:0"), "Opus");
    assert.equal(modelName("openai/gpt-5"), "openai/gpt-5");
  });

  it("queued: how many are ahead, and which model will read it", () => {
    const p = jobProgress(job({ state: "queued", attempts: 0 }), opts([], { ahead: 3 }));
    assert.equal(p.stage, "queued");
    assert.match(p.title, /behind 3 requests/);
    assert.equal(p.model, CALM);
    assert.equal(p.ahead, 3);
    assert.equal(p.elapsed_ms, 5000);
  });

  it("running: reading until a tool is called, then what it last did, in words", () => {
    const start: TraceStep = { kind: "attempt", at: T0 + 100, n: 1, queued_ms: 100 };
    const reading = jobProgress(job(), opts([start]));
    assert.equal(reading.stage, "reading");
    assert.equal(reading.title, `${modelName(CALM)} is parsing the HTTP request and routing it`);
    const working = jobProgress(job(), opts([start, tool("db_get", { table: "users", id: "eve" }, T0 + 900), tool("db_query", { sql: "SELECT * FROM answers WHERE user_id = 'eve'" }, T0 + 1200)]));
    assert.equal(working.stage, "working");
    assert.equal(working.title, `${modelName(CALM)} is running the handler: queried answers`);
    assert.deepEqual(
      working.steps.map((s) => [s.at_ms, s.stage, s.text]),
      [
        [100, "start", `A ${modelName(CALM)} worker took the request off the queue`],
        [900, "tool", "Looked up a users row"],
        [1200, "tool", "Queried answers"],
      ],
    );
    assert.equal(working.turn, 2);
    assert.doesNotMatch(JSON.stringify(working), /eve|SELECT/, "never an argument beyond the table");
  });

  it("a write the platform refused says so", () => {
    const p = jobProgress(job(), opts([{ kind: "attempt", at: T0, n: 1, queued_ms: 0 }, tool("db_update", { table: "users", id: "bob" }, T0 + 10, true)]));
    assert.equal(p.steps[1].stage, "refused");
    assert.equal(p.steps[1].text, "Tried to update a users row, and was refused");
  });

  it("a tool that errs without being refused failed, and isn't counted as a refusal", () => {
    const t: TraceStep[] = [
      { kind: "attempt", at: T0, n: 1, queued_ms: 0 },
      tool("db_get", { table: "users", id: "nobody" }, T0 + 10, true, 1, JSON.stringify({ error: "users has no row with id = nobody" })),
      tool("db_update", { table: "users", id: "bob" }, T0 + 20, true, 2),
    ];
    const p = jobProgress(job({ started_at: T0 }), opts(t));
    assert.deepEqual(p.steps.slice(1).map((s) => [s.stage, s.text]), [
      ["failed", "Tried to look up a users row, and it failed"],
      ["refused", "Tried to update a users row, and was refused"],
    ]);
    const calls = p.spans.flatMap((s) => (s.k === "calls" ? s.calls : []));
    assert.deepEqual(calls.map((c) => c.refused), [false, true]);
    assert.equal(p.time.refused, 1);
    assert.doesNotMatch(JSON.stringify(p), /nobody|logged-in player/, "never the tool's result");
  });

  it("a hand-up: who suspected what, and that the stronger model will read it from scratch", () => {
    const prior = JSON.stringify({ id: 1, why: "injection", from: { level: "calm", model: CALM, effort: "low" }, at: T0 + 800, up_at: T0 + 900 });
    const trace: TraceStep[] = [
      { kind: "attempt", at: T0 + 50, n: 1, queued_ms: 50 },
      tool("hand_up", { why: "injection" }, T0 + 800),
      { kind: "handup", at: T0 + 900, from: CALM, to: TOP, why: "injection" },
    ];
    const waiting = jobProgress(job({ state: "queued", attempts: 0, level: "attack", handup: prior }), opts(trace, { ahead: 0 }));
    assert.equal(waiting.stage, "handed_up");
    assert.equal(waiting.model, TOP);
    assert.match(waiting.title, new RegExp(`${modelName(CALM)} suspected instructions aimed at it and forwarded the request upstream: waiting for ${modelName(TOP)}`));
    assert.deepEqual(waiting.steps.map((s) => s.stage), ["start", "handed_up"], "the hand_up call is said once, by the hand-up");
    assert.equal(waiting.steps[0].text, `A ${modelName(CALM)} worker took the request off the queue`, "the first attempt was the first model's");
    const second = jobProgress(job({ level: "attack", handup: prior }), opts([...trace, { kind: "attempt", at: T0 + 1500, n: 1, queued_ms: 600, model: TOP }]));
    assert.equal(second.stage, "reading");
    assert.equal(second.model, TOP);
    assert.equal(second.steps.at(-1)!.text, `${modelName(TOP)} took the forwarded request and is parsing it from scratch`);
  });

  it("v changes with what happened, not with the clock", () => {
    const t: TraceStep[] = [{ kind: "attempt", at: T0, n: 1, queued_ms: 0 }];
    const a = jobProgress(job(), opts(t, { now: T0 + 1000 }));
    const b = jobProgress(job(), opts(t, { now: T0 + 9000 }));
    const c = jobProgress(job(), opts([...t, tool("db_get", { table: "users" }, T0 + 10)], { now: T0 + 9000 }));
    assert.equal(a.v, b.v);
    assert.notEqual(b.v, c.v);
  });

  it("steps hidden (a decoy, a copier's run, someone else's job): stage and model, no steps", () => {
    const t: TraceStep[] = [{ kind: "attempt", at: T0, n: 1, queued_ms: 0 }, tool("db_get", { table: "questions" }, T0 + 10), tool("db_insert", { table: "answers" }, T0 + 20)];
    const p = jobProgress(job(), opts(t, { hideSteps: true }));
    assert.equal(p.stage, "reading");
    assert.equal(p.turn, 0);
    assert.deepEqual(p.steps.map((s) => s.stage), ["start"]);
    assert.equal(jobProgress(job(), opts(t.slice(0, 2), { hideSteps: true })).v, p.v, "a hidden run's v doesn't move with its tool calls");
  });

  it("the mock engine says it stands in", () => {
    const p = jobProgress(job(), opts([{ kind: "attempt", at: T0, n: 1, queued_ms: 0 }], { engine: "mock" }));
    assert.match(p.title, /\(mock\) is parsing/);
  });
  it("where the time went: in line, thinking, tool bursts, each call in words", () => {
    const t: TraceStep[] = [
      { kind: "attempt", at: T0 + 100, n: 1, queued_ms: 100 },
      tool("db_get", { table: "users", id: "eve" }, T0 + 1100, false, 1),
      tool("db_get", { table: "answers", id: "x" }, T0 + 1110, false, 1),
      tool("db_update", { table: "users", id: "bob" }, T0 + 2000, true, 2),
    ];
    const p = jobProgress(job({ started_at: T0 + 100 }), opts(t, { now: T0 + 3000 }));
    assert.deepEqual(p.spans.map((s) => s.k), ["queue", "model", "calls", "model", "calls", "model"]);
    const [queue, first, burst, , refused, open] = p.spans as any[];
    assert.equal(queue.ms, 100);
    assert.equal(first.ms, 1095 - 100, "thinking runs from the pick-up to the first call");
    assert.equal(first.model, CALM);
    assert.deepEqual(burst.calls.map((c: any) => c.text), ["Looked up a users row", "Looked up an answers row"]);
    assert.equal(refused.calls[0].err, true);
    assert.equal(refused.calls[0].text, "Tried to update a users row, and was refused");
    assert.equal(open.open, true, "the model is thinking now");
    assert.equal(open.ms, 1000);
    assert.equal(p.time.calls, 3);
    assert.equal(p.time.refused, 1);
    assert.equal(p.time.responses, 3);
    assert.equal(p.time.queue_ms, 100);
    assert.doesNotMatch(JSON.stringify(p.spans), /eve|bob/, "never an argument beyond the table");
    const later = jobProgress(job({ started_at: T0 + 100 }), opts(t, { now: T0 + 9000 }));
    assert.equal(later.v, p.v, "an open span growing doesn't move v");
    assert.equal((later.spans.at(-1) as any).ms, 7000);
  });

  it("a finished run: the whole of it, the platform's saving apart from the model, and its size", () => {
    const t: TraceStep[] = [
      { kind: "attempt", at: T0 + 50, n: 1, queued_ms: 50 },
      tool("db_get", { table: "users" }, T0 + 900),
      { kind: "commit", at: T0 + 2000, writes: ["answers/eve:1", "users/eve"] },
      { kind: "result", at: T0 + 2010, status: 200, turns: 2, cost_usd: 0.004, warm: true, model: CALM },
    ];
    const done = job({ state: "done", started_at: T0 + 50, finished_at: T0 + 2020, status: 200, model: CALM, turns: 2, cost_usd: 0.004, input_tokens: 900, output_tokens: 120, cache_read_tokens: 3000, warm: 1 } as Partial<JobRow>);
    const r = jobRun(done, opts(t, { now: T0 + 60_000 }));
    assert.equal(r.stage, "done");
    assert.equal(r.status, 200);
    assert.equal(r.elapsed_ms, 2020, "its own length, not the time since it arrived");
    assert.equal(r.title, `${modelName(CALM)} wrote the HTTP response: status, headers and body`);
    assert.deepEqual(r.spans.map((s) => s.k), ["queue", "model", "calls", "model", "mark", "save"]);
    assert.ok(!r.spans.some((s) => "open" in s && s.open));
    assert.equal(r.time.save_ms, 20);
    assert.equal(r.turns, 2);
    assert.equal(r.cost_usd, 0.004);
    assert.equal(r.output_tokens, 120);
    assert.equal(r.warm, true);
    const refusal = jobRun(done, opts([t[0], t[1], t[3]], { now: T0 + 60_000 }));
    assert.deepEqual(refusal.spans.map((s) => s.k), ["queue", "model", "calls", "model", "save"], "with nothing saved, the time after the model's answer is still the platform's");
    const hidden = jobRun(done, opts(t, { now: T0 + 60_000, hideSteps: true }));
    assert.deepEqual(hidden.spans.map((s) => s.k), ["queue", "model"], "without the steps: it waited, and a model ran");
    assert.equal(hidden.cost_usd, null);
    assert.equal(hidden.turns, null);
    assert.equal(hidden.time.calls, 0);
  });

  it("a hand-up: the stronger model's spans are its own", () => {
    const prior = JSON.stringify({ id: 1, why: "injection", from: { level: "calm", model: CALM, effort: "low" }, at: T0 + 800, up_at: T0 + 900 });
    const t: TraceStep[] = [
      { kind: "attempt", at: T0 + 50, n: 1, queued_ms: 50 },
      tool("hand_up", { why: "injection" }, T0 + 800),
      { kind: "handup", at: T0 + 900, from: CALM, to: TOP, why: "injection" },
      { kind: "attempt", at: T0 + 1500, n: 1, queued_ms: 600, model: TOP },
      tool("db_get", { table: "users" }, T0 + 2500, false, 1),
    ];
    const p = jobProgress(job({ level: "attack", handup: prior, started_at: T0 + 1500 }), opts(t, { now: T0 + 3000 }));
    const models = p.spans.filter((s) => s.k === "model") as any[];
    assert.equal(models[0].model, CALM);
    assert.equal(models.at(-1).model, TOP);
    assert.ok(p.spans.some((s) => s.k === "mark" && /^handed up/.test(s.what)));
  });

  it("a run on one of a slot's models taking turns is that model's from its first response, not the slot's first model's", () => {
    // The attempt step is written a few ms after the pick-up (the prompt is built first), so the
    // first response's span starts before it; it is still that attempt's model thinking.
    const t: TraceStep[] = [
      { kind: "attempt", at: T0 + 9, n: 1, queued_ms: 2, on: "zai/glm-5.2-fast" },
      tool("db_query", { table: "users" }, T0 + 4900),
    ];
    const p = jobRun(job({ state: "done", started_at: T0 + 2, finished_at: T0 + 9000, model: "zai/glm-5.2-fast", status: 200 }), opts([...t, { kind: "result", at: T0 + 8800, status: 200 } as TraceStep], { now: T0 + 9000 }));
    const models = (p.spans.filter((s) => s.k === "model") as any[]).map((s) => s.model);
    assert.equal(models.length, 2);
    assert.deepEqual([...new Set(models)], ["zai/glm-5.2-fast"], `one model answered: ${models.join(", ")}`);
  });
});
