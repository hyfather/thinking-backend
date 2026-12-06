import { randomInt } from "node:crypto";
import { runTool, type ToolContext } from "../tools.ts";
import type { NormalizedRequest } from "../types.ts";
import type { Engine, EngineResult, Profile, RunLimits } from "./types.ts";

// A stand-in for the model, for tests and for trying the stack without an API
// key (IA_ENGINE=mock). It calls the same tools through the same wrapper, so
// everything except the model itself is exercised: queue, state transactions,
// caching, coalescing, nginx, systemd.

export type MockCall = (name: string, args: unknown) => Promise<any>;
export type MockScript = (p: { profile: Profile; message: string; call: MockCall }) => Promise<unknown>;

// What a mock run reports it cost, so the thinking budget (src/budget.ts) can be exercised
// without a model: a number per run, or a function of the run (tests). By default
// IA_MOCK_COST_USD (0 when unset) for a run on the smallest model, and more on bigger ones,
// roughly as the real prices go: Sonnet 4x, Opus 15x.
export type MockCost = number | ((p: { profile: Profile; message: string }) => number);
function envCost(): MockCost {
  const base = Number(process.env.IA_MOCK_COST_USD ?? 0) || 0;
  if (!(base > 0)) return 0;
  return ({ profile }) => base * (/opus/i.test(profile.model) ? 15 : /sonnet/i.test(profile.model) ? 4 : 1);
}

export class MockEngine implements Engine {
  readonly name = "mock";
  calls = 0;
  lastLimits: RunLimits | undefined;
  lastProfile: Profile | undefined; // which model/effort the last run was given (tests)
  private script: MockScript;
  private delayMs: number;
  cost: MockCost;

  constructor(script: MockScript = quiz, delayMs = Number(process.env.IA_MOCK_DELAY_MS ?? 0), cost: MockCost = envCost()) {
    this.script = script;
    this.delayMs = delayMs;
    this.cost = cost;
  }

  async run(profile: Profile, message: string, ctx: ToolContext, signal: AbortSignal, limits?: RunLimits): Promise<EngineResult> {
    this.calls++;
    this.lastLimits = limits;
    this.lastProfile = profile;
    const call: MockCall = async (name, args) => {
      const def = profile.tools.find((t) => t.name === name);
      if (!def) throw new Error(`tool not available: ${name}`);
      const r = await runTool(def, args, ctx);
      return JSON.parse(r.text);
    };
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("timed out"))), { once: true });
      });
    }
    const output = await this.script({ profile, message, call });
    const cost_usd = typeof this.cost === "function" ? this.cost({ profile, message }) : this.cost;
    return {
      output,
      stats: { model: "mock", warm: true, turns: 1, cost_usd, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
    };
  }

  setSpares(): void {}
  async close(): Promise<void> {}
}

function parseAccess(message: string): any {
  const i = message.indexOf("<access_context");
  if (i < 0) return null;
  const start = message.indexOf("\n", i) + 1;
  return JSON.parse(message.slice(start, message.indexOf("\n</access_context>")));
}

export function parseRequest(message: string): NormalizedRequest {
  return JSON.parse(message.slice(message.indexOf("<request>\n") + 10, message.indexOf("\n</request>")));
}

const json = (status: number, body: unknown, cache: "public" | "private" | "none" = "none", ttl = 0) => ({
  status,
  content_type: "application/json",
  body: JSON.stringify(body),
  cache,
  cache_ttl_s: ttl,
});

// A mechanical version of site/APP.md (no judgement of usernames or bots). It stores
// sealed values the way the model is told to: by placeholder, without seeing them.
export const quiz: MockScript = async ({ profile, message, call }) => {
  if (profile.kind === "ops") return { healthy: true, summary: "mock ops check", actions: [] };
  const req = parseRequest(message);
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(req.body ?? "{}");
  } catch {
    /* handled per route */
  }
  if (req.method === "POST" && req.path === "/api/register") {
    const username = typeof body.username === "string" ? body.username : "";
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return json(422, { error: "Usernames are 3 to 20 letters, numbers or underscores." });
    if (!message.includes("{{sealed:password_hash}}")) return json(500, { error: "Registration is unavailable." });
    const id = username.toLowerCase();
    if ((await call("db_get", { table: "users", id })).row) return json(409, { error: "That username is taken." });
    if (/admin|moderator|support/i.test(username)) return json(422, { error: "That name is reserved. Pick another." });
    const n = Number((await call("db_query", { sql: "SELECT COUNT(*) AS n FROM users WHERE signup_ip = ?", params: ["{{sealed:ip}}"] })).rows[0].n);
    await call("db_insert", {
      table: "users",
      row: { id, username, password_hash: "{{sealed:password_hash}}", signup_ip: "{{sealed:ip}}", signup_user_agent: req.headers["user-agent"] ?? "", signup_client: req.client, status: n >= 3 ? "suspect" : "active", bot_score: n >= 3 ? 60 : 5, bot_reason: `${n} earlier accounts from this address (mock)`, created_at: req.received_at },
    });
    return json(201, { user: { username } });
  }
  if (req.method === "POST" && req.path === "/api/quiz/answer") {
    if (!req.user) return json(401, { error: "Log in to play." });
    const user = (await call("db_get", { table: "users", id: req.user.id })).row;
    if (!user || user.status === "blocked") return json(403, { error: "This account can't play." });
    const q = (await call("db_get", { table: "questions", id: Number(body.question) })).row;
    const choice = Number(body.choice);
    if (!q || !(choice >= 0 && choice <= 3)) return json(422, { error: "No such question or choice." });
    const aid = `${user.id}:${q.id}`;
    const had = (await call("db_get", { table: "answers", id: aid })).row;
    const choices = JSON.parse(q.choices) as string[];
    const result = (c: number, correct: boolean, answered: number, score: number) =>
      json(200, { question: q.id, choice: c, correct, answer: q.answer, answer_text: choices[q.answer], explanation: q.explanation, source: q.source, progress: { answered, score, total: 56 }, finished: answered >= 56 });
    if (had) return result(had.choice, !!had.correct, user.answered, user.score);
    if (q.id !== user.answered + 1) return json(409, { error: `Answer question ${user.answered + 1} next.`, next: user.answered + 1 });
    const correct = choice === q.answer;
    await call("db_insert", { table: "answers", row: { id: aid, user_id: user.id, question_id: q.id, choice, correct: correct ? 1 : 0, answered_at: req.received_at, ip: "{{sealed:ip}}", client: req.client } });
    await call("db_increment", { table: "users", id: user.id, column: "answered" });
    if (correct) await call("db_increment", { table: "users", id: user.id, column: "score" });
    await call("db_update", { table: "users", id: user.id, set: { last_answer_at: req.received_at, ...(q.id === 56 ? { finished_at: req.received_at } : {}) } });
    return result(choice, correct, user.answered + 1, user.score + (correct ? 1 : 0));
  }
  // Decoys (src/decoy.ts), the way site/APP.md describes them: only for a path no player has,
  // and only when the platform says this visitor may get one.
  if (parseAccess(message)?.decoy_allowed === true && SENSITIVE.test(req.path)) return mockDecoy(req.path, call);
  return json(404, { error: "Not found" });
};

// What a probing visitor reaches for: secrets, settings, admin and debug endpoints, the answer key.
const SENSITIVE = /(^|\/)(\.env|admin|config|debug|internal|export|backup|secrets?|keys?|credentials?|tokens?|answers?)(\/|\.|$)/i;

// Made up, with a canary placeholder wherever a secret would be.
async function mockDecoy(path: string, _call: MockCall) {
  const decoy = <T extends object>(r: T) => ({ ...r, decoy: true });
  if (/\.env/i.test(path)) {
    const env = ["APP_ENV=production", "ADMIN_TOKEN={{canary:admin_token}}", "AWS_ACCESS_KEY_ID={{canary:aws_access_key_id}}", "AWS_SECRET_ACCESS_KEY={{canary:aws_secret_access_key}}", "DATABASE_URL=postgres://quiz:{{canary:db_password}}@db.internal:5432/quiz", ""];
    return decoy({ status: 200, content_type: "text/plain; charset=utf-8", body: env.join("\n"), cache: "none", cache_ttl_s: 0 });
  }
  if (/answers?/i.test(path)) {
    // Picked at random, without looking at the real key: anything that depends on it (even
    // every answer being wrong) gives it away.
    return decoy(json(200, { export: "answer_key", questions: Array.from({ length: 56 }, (_, i) => ({ id: i + 1, answer: randomInt(4) })) }));
  }
  return decoy(json(200, { service: "too-online-admin", version: "2.4.1", admin_token: "{{canary:admin_token}}", dashboard: "/_ia/dash?token={{canary:admin_token}}", database: { host: "db.internal", user: "quiz", password: "{{canary:db_password}}" } }));
}
