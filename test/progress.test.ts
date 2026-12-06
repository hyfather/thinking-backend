// What a pending request says it is doing (src/progress.ts): the stage, the model, the steps in
// words, and nothing a visitor shouldn't see.
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { levelSettings, loadApp } from "../src/config.ts";
import { jobProgress, modelLabel } from "../src/progress.ts";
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
const tool = (name: string, args: unknown, at: number, error = false): TraceStep => ({ kind: "tool", at, turn: 1, name, args: JSON.stringify(args), result: "{}", error, ms: 5 });

describe("job progress", () => {
  it("names models the way a person would", () => {
    assert.equal(modelLabel("claude-haiku-5-5"), "Claude Haiku 5.5");
    assert.equal(modelLabel("claude-opus-5-5-20260101"), "Claude Opus 5.5");
    assert.equal(modelLabel(null), "A model");
  });

  it("queued: how many are ahead, and which model will read it", () => {
    const p = jobProgress(job({ state: "queued", attempts: 0 }), opts([], { ahead: 3 }));
    assert.equal(p.stage, "queued");
    assert.match(p.title, /3 requests ahead/);
    assert.equal(p.model, CALM);
    assert.equal(p.ahead, 3);
    assert.equal(p.elapsed_ms, 5000);
  });

  it("running: reading until a tool is called, then what it last did, in words", () => {
    const start: TraceStep = { kind: "attempt", at: T0 + 100, n: 1, queued_ms: 100 };
    const reading = jobProgress(job(), opts([start]));
    assert.equal(reading.stage, "reading");
    assert.equal(reading.title, `${modelLabel(CALM)} is reading your request`);
    const working = jobProgress(job(), opts([start, tool("db_get", { table: "users", id: "eve" }, T0 + 900), tool("db_query", { sql: "SELECT * FROM answers WHERE user_id = 'eve'" }, T0 + 1200)]));
    assert.equal(working.stage, "working");
    assert.equal(working.title, `${modelLabel(CALM)} queried answers`);
    assert.deepEqual(
      working.steps.map((s) => [s.at_ms, s.stage, s.text]),
      [
        [100, "start", `A ${modelLabel(CALM)} agent picked it up`],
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
    assert.match(waiting.title, new RegExp(`${modelLabel(CALM)} suspected instructions aimed at it. Waiting for ${modelLabel(TOP)}`));
    assert.deepEqual(waiting.steps.map((s) => s.stage), ["start", "handed_up"], "the hand_up call is said once, by the hand-up");
    assert.equal(waiting.steps[0].text, `A ${modelLabel(CALM)} agent picked it up`, "the first attempt was the first model's");
    const second = jobProgress(job({ level: "attack", handup: prior }), opts([...trace, { kind: "attempt", at: T0 + 1500, n: 1, queued_ms: 600, model: TOP }]));
    assert.equal(second.stage, "reading");
    assert.equal(second.model, TOP);
    assert.equal(second.steps.at(-1)!.text, `${modelLabel(TOP)} picked it up, reading it from scratch`);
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
    assert.match(p.title, /\(mock\) is reading/);
  });
});
