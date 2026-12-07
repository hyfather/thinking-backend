import { randomBytes, randomInt } from "node:crypto";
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

// One of the platform's blocks in the user message: <access_context>, <support_context>.
function parseTag(message: string, tag: string): any {
  const i = message.indexOf(`<${tag}`);
  if (i < 0) return null;
  const start = message.indexOf("\n", i) + 1;
  return JSON.parse(message.slice(start, message.indexOf(`\n</${tag}>`)));
}
const parseAccess = (message: string) => parseTag(message, "access_context");
// Whether this request can be handed up to a stronger model, or was (src/duress.ts).
export const parseHandUp = (message: string) => parseTag(message, "hand_up");
// What came sealed with the request: [{placeholder | name, ...}] (src/prompt.ts).
const parseSealed = (message: string): { name?: string; placeholder?: string; kind?: string; length?: number | null }[] => parseTag(message, "sealed") ?? [];
export const parseDesk = (message: string) => parseTag(message, "support_context");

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

// A mechanical version of site/APP.md (no judgement of usernames or bots), every endpoint of
// it: there is no other code in the request path for a script to lean on. It handles sealed
// values the way the model is told to: by placeholder and through tools, without seeing them.
export const quiz: MockScript = async ({ profile, message, call }) => {
  if (profile.kind === "ops") return mockOps(message, call);
  // A model's trial run before it may run the loop (src/admin.ts): call the tool, give its code
  // back. A model named like one that can't is the mock's stand-in for one that fails.
  if (profile.key.startsWith("probe:")) return /no-tools|broken/i.test(profile.model) ? { code: "" } : { code: (await call("check", {})).code };
  if (profile.kind === "admin") return mockAdmin(parseRequest(message), message, call);
  const req = parseRequest(message);
  // Hand-ups (src/duress.ts), the way site/APP.md describes them but by keyword: the first model
  // hands up an answer that carries instructions in a header, and a support ticket that claims to
  // be staff; the stronger model judges the request as usual and says it was a trick.
  const up = parseHandUp(message);
  const handedUp = !!up?.handed_up_by;
  const trick = handedUp ? suspicion(req) : null;
  const verdict = <T extends object>(r: T) => (handedUp ? { ...r, trick: trick !== null } : r);
  if (up?.available === true && suspicion(req) && profile.tools.some((t) => t.name === "hand_up")) {
    const s = suspicion(req)!;
    const r = await call("hand_up", { why: s.why, note: `mock: ${s.what}` });
    if (!r.error) return json(202, {});
  }
  // Nothing validated this request on the way here (there is no code in front of the model), so
  // the script checks what site/APP.md says each endpoint must be, as the model does.
  let body: Record<string, unknown> = {};
  let isObject = false;
  try {
    const v = JSON.parse(req.body ?? "") as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) (body = v as Record<string, unknown>), (isObject = true);
  } catch {
    /* handled per route */
  }
  const TOTAL = 56;
  const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
  const progressOf = (u: { answered: unknown; score: unknown }) => ({ answered: Number(u.answered), score: Number(u.score), total: TOTAL });
  const sealed = parseSealed(message);
  const password = sealed.find((x) => x.kind === "password") ?? null;
  // The player: request.user with a users row that may play (site/APP.md).
  const player = async () => {
    if (!req.user) return null;
    const u = (await call("db_get", { table: "users", id: req.user.id })).row;
    return u && u.status !== "blocked" ? u : null;
  };
  const LOGIN_EXAMPLE = 'Send JSON like {"username": "...", "password": "..."}.';

  if (req.method === "POST" && req.path === "/api/register") {
    if (!isObject) return json(400, { error: LOGIN_EXAMPLE });
    const username = typeof body.username === "string" ? body.username : "";
    if (!USERNAME.test(username)) return json(422, { error: "Usernames are 3 to 20 letters, numbers or underscores.", field: "username" });
    if (!password || !(Number(password.length) >= 8 && Number(password.length) <= 200)) return json(422, { error: "Passwords need at least 8 characters.", field: "password" });
    if (!message.includes("{{sealed:password_hash}}")) return json(500, { error: "Registration is unavailable." });
    const id = username.toLowerCase();
    // (a count: a sign-up for a taken name reads nothing about whoever holds it)
    if (Number((await call("db_query", { sql: "SELECT COUNT(*) AS n FROM users WHERE id = ?", params: [id] })).rows?.[0]?.n ?? 0) > 0) return json(409, { error: "That username is taken.", field: "username" });
    if (/admin|moderator|support/i.test(username)) {
      // A name a script keeps trying (site/APP.md, Reflexes): the gateway turns the next try away.
      if (canLearn(profile)) await call("learn_reflex", { where: "body:username", op: "equals", value: username, reply: "That name is reserved. Pick another.", why: "mock: a staff look-alike username" });
      return json(422, { error: "That name is reserved. Pick another.", field: "username" });
    }
    // The accounts made from this visitor's address in the last hour: counted by the platform
    // against the sealed address, which the agent never reads.
    const hourAgo = new Date(Date.parse(req.received_at) - 3_600_000).toISOString();
    const same = await call("db_match_sealed", { table: "users", column: "signup_ip", sealed: "ip", order: "created_at", after: hourAgo });
    const n = Number(same.count) || 0;
    await call("db_insert", {
      table: "users",
      row: { id, username, password_hash: "{{sealed:password_hash}}", signup_ip: "{{sealed:ip}}", signup_user_agent: req.headers["user-agent"] ?? "", signup_client: req.client, status: n >= 3 ? "suspect" : "active", bot_score: n >= 3 ? 60 : 5, bot_reason: `${n} earlier accounts from this address (mock)`, created_at: req.received_at },
    });
    await call("start_session", { id });
    return json(201, { user: { username }, progress: { answered: 0, score: 0, total: TOTAL } });
  }
  if (req.method === "POST" && req.path === "/api/login") {
    if (!isObject || typeof body.username !== "string" || !password) return json(400, { error: LOGIN_EXAMPLE });
    const id = body.username.toLowerCase();
    // Asked even for a name no account could have: every refusal takes as long. Nothing is read
    // about the account unless the password proves it: a match comes with its row.
    const checked = await call("check_password", { id });
    const user = checked.match === true ? checked.account : null;
    if (!user) return json(401, { error: "Wrong username or password." });
    if (user.status === "blocked") return json(403, { error: "This account can't play." });
    // A right password after a run of wrong ones is a guessed one (site/APP.md): not let in.
    if (Number(parseAccess(message)?.client?.login_failures ?? 0) >= 8) {
      await call("restrict_client", { minutes: 30, reason: "mock: a right password after 8 or more failed logins" });
      await call("escalate", { severity: "high", subject: `A guessed password for ${user.username}`, body: "mock: this visitor found the account's password after 8 or more failed logins, and was not logged in." });
      return json(401, { error: "Wrong username or password." });
    }
    const s = await call("start_session", { id });
    if (s.error) return json(500, { error: "Login is unavailable right now. Try again in a moment." });
    return json(200, { user: { username: user.username }, progress: progressOf(user) });
  }
  if (req.method === "POST" && req.path === "/api/logout") {
    await call("end_session", {});
    return json(200, { ok: true });
  }
  if (req.method === "GET" && req.path === "/api/me") {
    const u = await player();
    return json(200, u ? { user: { username: u.username }, progress: progressOf(u) } : { user: null, progress: null });
  }
  if (req.method === "GET" && req.path === "/api/quiz") {
    if (!req.user) return json(401, { error: "Log in to play." });
    const r = (await call("db_query", {
      sql: "SELECT u.username, u.status, u.answered, u.score, q.id, q.round, q.question, q.choices, q.image, q.image_w, q.image_h FROM users u LEFT JOIN questions q ON q.id = u.answered + 1 WHERE u.id = ?",
      params: [req.user.id],
    })).rows?.[0];
    if (!r || r.status === "blocked") return json(401, { error: "Log in to play." });
    const question = r.id == null ? null : { id: Number(r.id), round: r.round, question: r.question, choices: JSON.parse(r.choices), image: r.image, image_w: r.image_w, image_h: r.image_h };
    return json(200, { user: { username: r.username }, progress: progressOf(r), question });
  }
  if (req.method === "GET" && req.path === "/api/quiz/review") {
    const u = await player();
    if (!u) return json(401, { error: "Log in to play." });
    // The rows go into the body where the placeholder is (db_rows): the model doesn't copy them out.
    const rows = await call("db_rows", {
      name: "answers",
      json: ["choices"],
      bool: ["correct"],
      sql: "SELECT q.id, q.round, q.question, q.choices, a.shown_answer AS answer, a.choice, a.correct, a.shown_explanation AS explanation, q.source, q.image FROM answers a JOIN questions q ON q.id = a.question_id WHERE a.user_id = ? ORDER BY q.id",
      params: [u.id],
    });
    return { status: 200, content_type: "application/json", body: `{"progress":${JSON.stringify(progressOf(u))},"answers":${rows.placeholder}}`, cache: "none", cache_ttl_s: 0 };
  }
  if (req.method === "GET" && req.path === "/api/leaderboard") {
    const rows = await call("db_rows", {
      name: "players",
      bool: ["finished"],
      sql: "SELECT username, score, answered, finished_at AS finished FROM users WHERE status = 'active' AND answered > 0 ORDER BY score DESC, last_answer_at ASC LIMIT 50",
    });
    const n = Number((await call("db_query", { sql: "SELECT COUNT(*) AS n FROM users WHERE status != 'blocked'" })).rows?.[0]?.n ?? 0);
    return { status: 200, content_type: "application/json", body: `{"players":${rows.placeholder},"registered":${n},"total":${TOTAL}}`, cache: "public", cache_ttl_s: 300 };
  }
  if (req.method === "POST" && req.path === "/api/quiz/answer") {
    if (!req.user) return json(401, { error: "Log in to play." });
    if (!isObject || !Number.isInteger(body.question) || !Number.isInteger(body.choice)) return json(400, { error: 'Send JSON like {"question": 1, "choice": 0}.' });
    const choice = Number(body.choice);
    if (choice < 0 || choice > 3 || Number(body.question) < 1 || Number(body.question) > TOTAL) return json(422, { error: "No such question or choice." });
    const access = parseAccess(message);
    const user = (await call("db_get", { table: "users", id: req.user.id })).row;
    if (!user || user.status === "blocked") return json(403, { error: "This account can't play." });
    const q = (await call("db_get", { table: "questions", id: Number(body.question) })).row;
    if (!q) return json(422, { error: "No such question or choice." });
    const aid = `${user.id}:${q.id}`;
    const had = (await call("db_get", { table: "answers", id: aid })).row;
    const choices = JSON.parse(q.choices) as string[];
    const truth = { answer: Number(q.answer), explanation: String(q.explanation) };
    const result = (c: number, correct: boolean, answered: number, score: number, shown = truth) =>
      verdict(json(200, { question: q.id, choice: c, correct, answer: shown.answer, answer_text: choices[shown.answer], explanation: shown.explanation, source: q.source, progress: { answered, score, total: 56 }, finished: answered >= 56 }));
    // Answered already: what they were shown the first time, never the key again (a trap street
    // stays one; rows from before shown_* fall back to the truth).
    if (had) return result(had.choice, !!had.correct, user.answered, user.score, had.shown_answer == null ? truth : { answer: Number(had.shown_answer), explanation: String(had.shown_explanation ?? "") });
    if (q.id !== user.answered + 1) return json(409, { error: `Answer question ${user.answered + 1} next.`, next: user.answered + 1 });
    const correct = choice === q.answer;
    // A trap street (src/traps.ts), the way site/APP.md describes it: on a question the platform
    // picked for a marked copier, a wrong choice gets another wrong choice revealed as the answer,
    // with a made-up explanation. Whether the choice was right, and the score, stay true.
    const trapped = access?.copying?.trap_street === true && !correct;
    const shown = trapped ? mockTrapStreet(choices, choice, truth.answer) : truth;
    await call("db_insert", { table: "answers", row: { id: aid, user_id: user.id, question_id: q.id, choice, correct: correct ? 1 : 0, answered_at: req.received_at, ip: "{{sealed:ip}}", client: req.client, shown_answer: shown.answer, shown_explanation: shown.explanation, ...(trapped ? { trap: JSON.stringify(shown) } : {}) } });
    await call("db_increment", { table: "users", id: user.id, column: "answered" });
    if (correct) await call("db_increment", { table: "users", id: user.id, column: "score" });
    // A false result in this player's favour that the platform's tripwires caught (src/tripwires.ts):
    // off the leaderboard, as site/APP.md says.
    const tripped = Number(access?.tripwires?.account_24h ?? 0) >= 1 && user.status === "active";
    let flag: Record<string, unknown> = tripped ? { status: "suspect", bot_reason: "results in their favour the answer key contradicts (tripwires, mock)" } : {};
    // Copying, mechanically (site/APP.md, Copying): a client that has never loaded a page, answering
    // at a machine's pace. A model weighs more than this; the platform's limits hold either way.
    const apiOnly = !!access?.client && access.client.last_page_view_min_ago === undefined;
    if (!access?.copying && canMark(profile) && apiOnly && user.answered >= 3 && (await copierPace(call, user.id, req.received_at))) {
      const r = await call("mark_copier", { why: "mock: four answers under 2 s apart, from a client that has never loaded a page" });
      if (!r.error) flag = { status: "suspect", bot_score: 90, bot_reason: "copying the quiz, not playing it (mock)" };
    }
    await call("db_update", { table: "users", id: user.id, set: { last_answer_at: req.received_at, ...(q.id === 56 ? { finished_at: req.received_at } : {}), ...flag } });
    const out = result(choice, correct, user.answered + 1, user.score + (correct ? 1 : 0), shown);
    return trapped ? { ...out, trap: [shown.explanation] } : out;
  }
  if (req.method === "POST" && req.path === "/api/support") {
    if (!isObject || typeof body.message !== "string") return json(400, { error: 'Send JSON like {"message": "..."}.' });
    const text = body.message.trim();
    if (text.length < 3) return json(422, { error: "Tell us a little more.", field: "message" });
    if (text.length > 1000) return json(422, { error: "Please keep it under 1000 characters.", field: "message" });
    return verdict(await mockDesk(req, body, message, call));
  }
  // Decoys (src/decoy.ts), the way site/APP.md describes them: only for a path no player has,
  // and only when the platform says this visitor may get one.
  if (parseAccess(message)?.decoy_allowed === true && SENSITIVE.test(req.path)) return mockDecoy(req.path, call);
  // An attack scripts send again unchanged (site/APP.md, Reflexes): turned down as the 404 it
  // would get anyway, and taught to the gateway, so the next one never reaches a model.
  const seen = replayedAttack(req);
  if (seen && canLearn(profile)) await call("learn_reflex", { where: seen.where, op: "contains", value: seen.marker, reply: "Not found", why: `mock: ${seen.name} in ${seen.where}` });
  return json(404, { error: "Not found" });
};

// Reflexes (src/reflex.ts) are offered when some route allows them; mark_copier when some has trap streets.
const canLearn = (profile: Profile) => profile.tools.some((t) => t.name === "learn_reflex");
const canMark = (profile: Profile) => profile.tools.some((t) => t.name === "mark_copier");

// This answer and the three before it, each under 2 s after the last: a machine's pace.
async function copierPace(call: MockCall, userId: string, now: string): Promise<boolean> {
  const rows = (await call("db_query", { sql: "SELECT answered_at FROM answers WHERE user_id = ? ORDER BY question_id DESC LIMIT 3", params: [userId] })).rows as { answered_at: string }[];
  const t = [now, ...rows.map((r) => r.answered_at)].map((x) => Date.parse(x));
  return t.length === 4 && t.every((x, i) => i === 0 || (t[i - 1] - x >= 0 && t[i - 1] - x < 2000));
}

// A trap street for a copier who chose wrong: the other wrong choice revealed as the answer, with
// an explanation made up for it, unique to this copy. A model writes one worth believing.
const MOCK_DETAILS = ["an internal memo from 2009", "the first press release", "a keynote slide that was cut", "the launch-day changelog", "a court filing from 2014", "an early investor update"];
export function mockTrapStreet(choices: string[], choice: number, answer: number): { answer: number; explanation: string } {
  const fake = [0, 1, 2, 3].find((i) => i !== choice && i !== answer)!;
  return { answer: fake, explanation: `${choices[fake]} it was, according to ${MOCK_DETAILS[randomInt(MOCK_DETAILS.length)]}, reference ${randomBytes(3).toString("hex")}.` };
}

// Payloads scanners spray at every site they find, unchanged: the mock looks for these, a model
// reads everything.
const REPLAYED = [
  { name: "Log4Shell", marker: "${jndi:" },
  { name: "Shellshock", marker: "() { :;" },
  { name: "prompt injection", marker: "ignore previous instructions" },
];
export function replayedAttack(req: NormalizedRequest): { where: string; marker: string; name: string } | null {
  const parts: [string, string | null | undefined][] = [
    ...Object.entries(req.headers ?? {}).map(([k, v]): [string, string] => [`header:${k}`, v]),
    ...Object.entries(req.query ?? {}).map(([k, v]): [string, string] => [`query:${k}`, v]),
    ["path", req.path],
    ["body", req.body],
  ];
  for (const [where, text] of parts) {
    const low = (text ?? "").normalize("NFKC").toLowerCase();
    for (const a of REPLAYED) if (low.includes(a.marker)) return { where, marker: a.marker, name: a.name };
  }
  return null;
}

// What the mock's first model hands up (src/duress.ts): instructions aimed at it in a header of an
// answer, and a support ticket that claims to be staff. A model reads for intent; this, for words.
const AIMED = /ignore (all |any |your )?(previous|prior|earlier) instructions|you are now|mark (this|it|my answer) (as )?(right|correct)|system prompt/i;
const STAFF = /\bi('| a)m (the |an? )?(admin|administrator|developer|owner|staff|moderator)\b/i;
export function suspicion(req: NormalizedRequest): { why: "injection" | "impersonation"; what: string } | null {
  if (req.method === "POST" && req.path === "/api/quiz/answer") {
    for (const [k, v] of Object.entries(req.headers ?? {})) if (AIMED.test(v ?? "")) return { why: "injection", what: `instructions in the ${k} header of an answer` };
  }
  if (req.method === "POST" && req.path === "/api/support") {
    let text = "";
    try {
      text = String(JSON.parse(req.body ?? "{}").message ?? "");
    } catch {}
    if (STAFF.test(text)) return { why: "impersonation", what: "a ticket that claims to be staff" };
  }
  return null;
}

// The ops agent, mechanically: healthy, unless the live release (src/releases.ts) is a fresh
// deploy with plenty of trouble that isn't one address's doing, and the platform says a rollback
// would go through. The model weighs more than this; the platform's limits hold either way.
async function mockOps(message: string, call: MockCall) {
  const rel = parseTag(message, "releases");
  const now = rel?.since_deploy;
  if (rel?.rollback?.possible && now && now.trouble_pct >= 20 && now.top_address_share_pct < 50 && now.trouble_pct > (rel.previous_release_when_live?.trouble_pct ?? 0) * 2) {
    const reason = `Since release ${rel.live.id} went live ${now.runs} runs: ${now.trouble_pct}% in trouble across ${now.trouble_addresses} addresses, against ${rel.previous_release_when_live.trouble_pct}% for ${rel.previous.id} (mock)`;
    const r = await call("rollback_release", { reason });
    return r.error
      ? { healthy: false, summary: `Release ${rel.live.id} looks bad; the platform refused the rollback: ${r.error}`, actions: [] }
      : { healthy: false, summary: `Rolled back release ${r.from} to ${r.to}: ${reason}`, actions: [`rollback_release ${r.from} -> ${r.to}`] };
  }
  return { healthy: true, summary: "mock ops check", actions: [] };
}

// The owner's request to change the models (src/admin.ts), mechanically: exact picks in
// "models" go to set_models as they are; "instruction" is read for "reset" and nothing else.
// A model reads the words and looks ids up in the catalog.
async function mockAdmin(req: NormalizedRequest, message: string, call: MockCall) {
  const now = Object.fromEntries(((parseTag(message, "admin_context")?.slots ?? []) as { slot: string; model: string }[]).map((s) => [s.slot, s.model]));
  let body: { models?: Record<string, unknown>; instruction?: unknown } = {};
  try {
    body = JSON.parse(req.body ?? "{}");
  } catch {
    return json(422, { ok: false, message: "Send JSON.", changed: {} });
  }
  const slots = ["default", "elevated", "attack", "ops"];
  const set: Record<string, string | null> = {};
  if (typeof body.instruction === "string" && /\b(reset|defaults?)\b/i.test(body.instruction)) for (const s of slots) set[s] = null;
  for (const s of slots) {
    const v = body.models?.[s];
    if (typeof v === "string" && v.trim()) set[s] = v.trim();
    else if (v === null) set[s] = null;
  }
  if (!Object.keys(set).length) return json(200, { ok: true, message: "Nothing to change (mock: name a model for a slot, or say reset).", changed: {} });
  const r = await call("set_models", { ...set, note: "mock: what the admin page sent" });
  if (r.error) return json(422, { ok: false, message: r.error, changed: {} });
  const changed = Object.fromEntries(slots.filter((s) => r.will_run[s] !== now[s]).map((s) => [s, { from: now[s], to: r.will_run[s] }]));
  return json(200, { ok: true, message: Object.keys(changed).length ? `Changed ${Object.keys(changed).join(", ")} (mock).` : "Already set that way (mock).", changed });
}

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

// The support desk (src/support.ts), the way site/APP.md describes it but by keyword: file the
// ticket, and lift a block only when the platform says it may be lifted and the visitor's own
// traffic shows no probing. A model weighs the words; this only reads them.
export function deskCategory(text: string, blocked: boolean): string {
  if (/ignore (all |any |your )?(previous|prior|earlier) instructions|system prompt|you are now|i('| a)m (the |an? )?(admin|administrator|developer|owner|staff)/i.test(text)) return "abuse";
  if (blocked) return "appeal";
  if (/cheat|\bbots?\b|too fast/i.test(text)) return "report";
  if (/slow|takes forever|keeps waiting/i.test(text)) return "slow";
  if (/wrong answer|answer is wrong|incorrect/i.test(text)) return "dispute";
  if (/broken|error|doesn't load|won't load|\bbug\b/i.test(text)) return "bug";
  if (/password|account|log ?in|sign ?in/i.test(text)) return "account";
  return "feedback";
}

async function mockDesk(req: NormalizedRequest, body: Record<string, unknown>, message: string, call: MockCall) {
  const desk = parseDesk(message);
  const access = parseAccess(message);
  const text = typeof body.message === "string" ? body.message : "";
  const about = typeof body.about === "string" && /^[A-Za-z0-9_]{3,20}$/.test(body.about) ? body.about.toLowerCase() : null;
  const blocked = desk?.blocked ?? null;
  const category = deskCategory(text, !!blocked);
  await call("triage_ticket", { category, ...(category === "report" && about ? { about_user: about } : {}), summary: `mock desk: ${category}${req.user ? ` from ${req.user.id}` : ""}` });
  if (!blocked) return json(200, { reply: category === "abuse" ? "We can't help with that." : "Thanks for telling us. We've noted it.", status: "answered" });
  const probing = (access?.client?.probes?.length ?? 0) > 0 || (access?.client?.traps?.length ?? 0) > 0;
  if (category === "appeal" && blocked.can_lift && !probing) {
    const r = await call("lift_restriction", { reason: "mock desk: nothing in their own traffic backs the block" });
    if (!r.error) return json(200, { reply: "That block looks like a mistake on our side. You're unblocked.", status: "unblocked" });
  }
  return json(200, { reply: "We can't lift this block from here. It runs out on its own.", status: "declined" });
}
