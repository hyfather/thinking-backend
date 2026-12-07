// Accounts with no code in front of the model (src/auth.ts, src/tools.ts): a password travels
// sealed and encrypted, the agent decides a login with tools that tell it yes or no, and the
// platform starts a session only for the account a request proved a password for or created.
// A route reads as NULL what it doesn't need (site/app.json "hide"), and rows can go straight
// into a response without passing through the model (db_rows).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { hashPassword, openSecret, passwordIn, redactBody, type SealedMap, sealSecret, sessionSecretOf, unsealParams, unsealRow } from "../src/auth.ts";
import { config, loadApp, validateApp } from "../src/config.ts";
import { knobDefaults } from "../src/db.ts";
import { mayWrite } from "../src/grants.ts";
import { httpSystemPrompt } from "../src/prompt.ts";
import { AppStore } from "../src/store.ts";
import { type AuthRun, fillRows, runTool, type ToolContext, toolsFor } from "../src/tools.ts";
import type { JobRow } from "../src/types.ts";

const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";
const SITE = path.resolve(import.meta.dirname, "../site");
const QUIZ = loadApp(SITE).app;
const SECRET = sessionSecretOf(config);

describe("a password on its way to the model", () => {
  it("is taken out of the body, whatever shape the body has", () => {
    assert.equal(redactBody('{"username":"ann","password":"hunter2hunter2"}'), '{"username":"ann","password":"[redacted]"}');
    // a form post and a body cut short are not JSON: redacted where they stand
    assert.equal(redactBody("username=ann&password=hunter2hunter2&x=1"), "username=ann&password=[redacted]&x=1");
    assert.equal(redactBody('{"username":"ann","password":"hunter2hunter2'), '{"username":"ann","password":"[redacted]"');
    assert.equal(redactBody('{"question":1,"choice":0}'), '{"question":1,"choice":0}');
  });

  it("travels sealed: encrypted while it waits, opened only with the platform's key", () => {
    assert.equal(passwordIn('{"username":"ann","password":"hunter2hunter2"}'), "hunter2hunter2");
    assert.equal(passwordIn('{"username":"ann"}'), null);
    assert.equal(passwordIn('{"password":{"$ne":""}}'), null, "only a string is a password");
    assert.equal(passwordIn("password=hunter2hunter2"), null);
    const sealed = sealSecret("hunter2hunter2", SECRET);
    assert.ok(!sealed.includes("hunter2"));
    assert.notEqual(sealSecret("hunter2hunter2", SECRET), sealed, "a fresh nonce each time");
    assert.equal(openSecret(sealed, SECRET), "hunter2hunter2");
    assert.equal(openSecret(sealed, "another key"), null);
    assert.equal(openSecret(sealed.replace(/.$/, (c) => (c === "A" ? "B" : "A")), SECRET), null, "tampered with");
  });

  it("can't be stored or used in a query; only its hash can go in the one column the app names", () => {
    const sealed: SealedMap = {
      password: { value: sealSecret("hunter2hunter2", SECRET), columns: [], secret: true, length: 14 },
      password_hash: { value: "scrypt$x", columns: ["users.password_hash"] },
    };
    assert.throws(() => unsealRow(sealed, "users", { meta: "{{sealed:password}}" }), /can't be stored anywhere/);
    assert.throws(() => unsealRow(sealed, "users", { password_hash: "{{sealed:password}}" }), /can't be stored anywhere/);
    assert.throws(() => unsealParams(sealed, ["{{sealed:password}}"]), /cannot be used in a query/);
    assert.deepEqual(unsealRow(sealed, "users", { password_hash: "{{sealed:password_hash}}" }), { password_hash: "scrypt$x" });
    assert.throws(() => unsealRow(sealed, "users", { username: "{{sealed:password_hash}}" }), /may only be written to users.password_hash/);
  });

  it("is hashed only for a route whose grant could store the hash", () => {
    const writes = (match: string) => QUIZ.routes.find((r) => r.match === match)?.writes ?? null;
    assert.equal(mayWrite(writes("POST /api/register"), "users", "password_hash"), true);
    assert.equal(mayWrite(writes("POST /api/login"), "users", "password_hash"), false);
    assert.equal(mayWrite(writes("POST /api/quiz/answer"), "users", "password_hash"), false);
    assert.equal(mayWrite("*", "users", "password_hash"), true);
  });
});

describe("site/app.json: accounts, sealed values and what a route can't read", () => {
  it("the quiz names its accounts table, and every endpoint is a route an agent answers", () => {
    assert.deepEqual(QUIZ.accounts, { table: "users", password: "password_hash", username: "username" });
    assert.deepEqual(QUIZ.sealed, { ip: ["users.signup_ip", "answers.ip"] });
    for (const match of ["POST /api/login", "POST /api/logout", "POST /api/register", "GET /api/me", "GET /api/quiz", "GET /api/quiz/review", "GET /api/leaderboard", "POST /api/quiz/answer", "POST /api/support"]) {
      assert.ok(QUIZ.routes.some((r) => r.match === match), match);
    }
    for (const tool of ["check_password", "start_session", "end_session", "db_match_sealed", "db_rows"]) assert.ok(toolsFor("http", config, QUIZ).some((t) => t.name === tool), tool);
    assert.ok(!toolsFor("http", config, { ...QUIZ, accounts: undefined }).some((t) => t.name === "check_password"), "no accounts, no account tools");
    assert.ok(!toolsFor("ops", config, QUIZ).some((t) => /session|password/.test(t.name)), "never the ops agent's");
  });

  it("refuses a password hash or an address an agent could read", () => {
    const bad = (more: object) => validateApp({ ...QUIZ, ...more } as never);
    assert.deepEqual(validateApp(QUIZ), []);
    assert.match(bad({ hidden_columns: ["users.signup_ip", "answers.ip", "answers.trap"] }).join("\n"), /accounts.password: users.password_hash must be in hidden_columns/);
    assert.match(bad({ sealed: { ip: ["users.username"] } }).join("\n"), /sealed.ip: users.username must be in hidden_columns/);
    assert.match(bad({ accounts: { table: "users" } }).join("\n"), /accounts: \{"table"/);
    assert.match(bad({ routes: [{ match: "GET /x", hide: ["questions"] }] }).join("\n"), /routes\[0\].hide: an array of "table.column"/);
  });

  it("the agent is told nothing ran before it, and that a login is its decision", () => {
    const p = httpSystemPrompt(QUIZ, "x");
    assert.match(p, /No code answers a request before you or instead of you/);
    assert.match(p, /Logging someone in is your decision/);
    assert.match(p, /A matching password is a fact about the password, not about who is typing it/);
  });
});

describe("the account tools", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let dir: string;
  let store: AppStore;
  const tool = (name: string) => toolsFor("http", config, QUIZ).find((t) => t.name === name)!;
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "accounts-"));
    store = await AppStore.open(dir, SITE);
    store.setHidden(QUIZ.hidden_columns);
    const tx = store.txn(false, true);
    tx.insert("users", { id: "ann", username: "Ann", password_hash: await hashPassword("anns-password"), signup_ip: "203.0.113.5", created_at: "2026-12-07T10:00:00Z" });
    tx.insert("users", { id: "bob", username: "Bob", password_hash: await hashPassword("bobs-password"), signup_ip: "203.0.113.5", created_at: "2026-12-07T11:00:00Z" });
    tx.insert("users", { id: "cat", username: "Cat", password_hash: await hashPassword("cats-password"), signup_ip: "198.51.100.9", created_at: "2026-12-07T11:30:00Z" });
    assert.equal(tx.commit(), null);
  });
  after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // One request's run: what came sealed with it, on a route that hides what `hide` says.
  const run = (o: { password?: string; ip?: string; hide?: string[] } = {}) => {
    const sealed: SealedMap = {};
    if (o.ip) sealed.ip = { value: o.ip, columns: ["users.signup_ip", "answers.ip"], match: ["users.signup_ip", "answers.ip"] };
    if (o.password !== undefined) sealed.password = { value: sealSecret(o.password, SECRET), columns: [], secret: true, length: o.password.length };
    const auth: AuthRun = {};
    const ctx: ToolContext = { db: null as never, cfg: config, app: QUIZ, job: { id: "j".repeat(32), kind: "http", client: "c".repeat(32), route: "POST /api/login" } as JobRow, tx: store.txn(false, false, null, null, o.hide ?? null), knobDefaults: knobDefaults(config), sealed, auth, rows: new Map() };
    const call = async (name: string, args: unknown) => JSON.parse((await runTool(tool(name), args, ctx)).text);
    return { ctx, auth, call };
  };

  it("check_password says yes or no, the same for a wrong password and a name nobody has", async () => {
    const wrong = run({ password: "not-anns-password" });
    assert.deepEqual(await wrong.call("check_password", { id: "ann" }), { match: false });
    assert.deepEqual(await run({ password: "anything-at-all" }).call("check_password", { id: "nobody" }), { match: false });
    // the right password comes with the account's row, as an agent may read it: never without
    const ok = await run({ password: "anns-password" }).call("check_password", { id: "ann" });
    assert.deepEqual([ok.match, ok.account.username, ok.account.password_hash, ok.account.signup_ip], [true, "Ann", null, null]);
    assert.equal("account" in (await wrong.call("check_password", { id: "ann" })), false);
    assert.match((await run({}).call("check_password", { id: "ann" })).error, /came with no password/);
  });

  it("one request checks one account: a password can't be tried down a list of names", async () => {
    const r = run({ password: "bobs-password" });
    assert.deepEqual(await r.call("check_password", { id: "ann" }), { match: false });
    assert.match((await r.call("check_password", { id: "bob" })).error, /one request checks one account's password/);
    assert.equal(r.auth.verified, undefined);
  });

  it("start_session: only the account whose password this request proved, or one it created", async () => {
    const r = run({ password: "anns-password" });
    assert.match((await r.call("start_session", { id: "ann" })).error, /only for the account whose password this request proved/, "not before the check");
    assert.equal((await r.call("check_password", { id: "ann" })).match, true);
    assert.match((await r.call("start_session", { id: "bob" })).error, /only for the account whose password/, "never one a request merely names");
    assert.equal((await r.call("start_session", { id: "ann" })).ok, true);
    assert.deepEqual(r.auth.session, { id: "ann", username: "Ann" });
    // a wrong password proves nothing
    const w = run({ password: "wrong-password" });
    await w.call("check_password", { id: "ann" });
    assert.match((await w.call("start_session", { id: "ann" })).error, /only for the account/);
    assert.equal(w.auth.session, undefined);
    // an account this run inserted is its visitor's own
    const s = run({ password: "dans-password" });
    assert.match((await s.call("start_session", { id: "dan" })).error, /only for the account/);
    s.ctx.tx.insert("users", { id: "dan", username: "Dan", password_hash: "h", created_at: "t" });
    assert.equal((await s.call("start_session", { id: "dan" })).ok, true);
    assert.deepEqual(s.auth.session, { id: "dan", username: "Dan" });
    // logging out is always theirs to ask
    assert.equal((await run({}).call("end_session", {})).ok, true);
  });

  it("db_match_sealed finds the accounts from this visitor's address without showing an address", async () => {
    const r = run({ ip: "203.0.113.5" });
    const all = await r.call("db_match_sealed", { table: "users", column: "signup_ip", sealed: "ip", order: "created_at" });
    assert.equal(all.count, 2);
    assert.deepEqual(all.rows.map((u: { id: string; signup_ip: unknown; password_hash: unknown }) => [u.id, u.signup_ip, u.password_hash]), [["bob", null, null], ["ann", null, null]]);
    const late = await r.call("db_match_sealed", { table: "users", column: "signup_ip", sealed: "ip", order: "created_at", after: "2026-12-07T10:30:00Z" });
    assert.deepEqual([late.count, late.rows.map((u: { id: string }) => u.id)], [1, ["bob"]]);
    assert.ok(!JSON.stringify(all).includes("203.0.113"), "no address in what the agent gets back");
    // only where the app says an address may be matched, and never a password
    assert.match((await r.call("db_match_sealed", { table: "users", column: "username", sealed: "ip" })).error, /may only be matched in users.signup_ip, answers.ip/);
    assert.match((await run({ password: "x".repeat(9) }).call("db_match_sealed", { table: "users", column: "password_hash", sealed: "password" })).error, /no sealed value named "password" that can be matched/);
    // an agent's own query still can't compare against the hidden column
    assert.deepEqual((await r.call("db_query", { sql: "SELECT COUNT(*) AS n FROM users WHERE signup_ip = '203.0.113.5'" })).rows, [{ n: 0 }]);
  });

  it("a route reads as NULL what it has no use for: the answer key, on every route that doesn't judge an answer", async () => {
    const hide = QUIZ.routes.find((r) => r.match === "GET /api/quiz")!.hide!;
    const r = run({ hide });
    const q = (await r.call("db_get", { table: "questions", id: 1 })).row;
    assert.deepEqual([q.answer, q.explanation, q.source], [null, null, null]);
    assert.ok(typeof q.question === "string" && q.question.length > 0, "the question itself is there");
    assert.deepEqual((await r.call("db_query", { sql: "SELECT COUNT(*) AS n FROM questions WHERE answer IN (0, 1, 2, 3)" })).rows, [{ n: 0 }], "nor can it be guessed with a WHERE");
    assert.deepEqual((await r.call("db_query", { sql: "SELECT group_concat(answer) AS k, max(password_hash) AS h FROM questions, users" })).rows, [{ k: null, h: null }]);
    // the route that judges answers reads it
    assert.equal(typeof (await run({}).call("db_get", { table: "questions", id: 1 })).row.answer, "number");
  });

  it("db_rows puts a query's rows into the response body, under the same rules as any read", async () => {
    const r = run({ hide: ["questions.answer"] });
    const staged = await r.call("db_rows", { name: "qs", json: ["choices"], bool: ["has_image"], sql: "SELECT id, choices, answer, image != '' AS has_image FROM questions WHERE id <= 2 ORDER BY id" });
    assert.deepEqual([staged.placeholder, staged.count], ["{{rows:qs}}", 2]);
    const body = JSON.parse(fillRows(`{"total":56,"questions":${staged.placeholder}}`, r.ctx.rows));
    assert.equal(body.questions.length, 2);
    assert.ok(Array.isArray(body.questions[0].choices) && body.questions[0].choices.length === 4, "JSON text embedded as JSON");
    assert.equal(body.questions[0].has_image, true);
    assert.equal(body.questions[0].answer, null, "hidden here too");
    const one = await r.call("db_rows", { name: "me", first: true, sql: "SELECT username FROM users WHERE id = ?", params: ["ann"] });
    assert.equal(fillRows(`{"user":${one.placeholder},"none":{{rows:nothing_staged}}}`, r.ctx.rows), '{"user":{"username":"Ann"},"none":null}');
    assert.match((await r.call("db_rows", { name: "w", sql: "DELETE FROM users" })).error, /only SELECT/);
  });
});
