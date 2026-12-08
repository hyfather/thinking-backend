// Every endpoint is the agent's, end to end, on a throwaway instance (gateway + worker in this
// process, the mock engine in place of the model): signing up, logging in and out, who am I, the
// next question, a review and the leaderboard are each a run, with no code of the app's in
// front of it. A login is the agent's decision: a wrong password and an unknown name get the same
// answer, a right password after a run of guesses is not let in, and the cookie goes to the
// visitor whose request it was and nobody else. Nothing about a password is kept.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "accounts-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: path.join(dir, "data"), IA_SITE_DIR: path.resolve(import.meta.dirname, "../site"),
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine } = await import("../src/engine/mock.ts");

const base = `http://127.0.0.1:${port}`;
interface Who {
  ip: string;
  ua?: string;
  cookie?: string;
  session?: string;
}
const PASSWORD = "correct horse battery";
const send = async (method: string, p: string, who: Who, body?: unknown, raw?: string) => {
  const headers: Record<string, string> = { "user-agent": who.ua ?? "Mozilla/5.0 (accounts test)", "content-type": "application/json", prefer: "wait=30", "x-real-ip": who.ip };
  if (who.cookie) headers.cookie = who.cookie;
  if (who.session) headers["x-ia-session"] = who.session;
  const res = await fetch(base + p, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const set = res.headers.getSetCookie().find((c) => c.startsWith("ia_session="));
  if (set) who.cookie = set.split(";")[0] === "ia_session=" ? undefined : set.split(";")[0];
  return { status: res.status, headers: res.headers, via: res.headers.get("x-ia-path"), setSession: set ?? null, text, json };
};

describe("accounts on a running instance: every endpoint is an agent run", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let store: Awaited<ReturnType<typeof AppStore.open>>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  before(async () => {
    db = openDb(config.dataDir);
    store = await AppStore.open(config.dataDir, config.siteDir, db);
    worker = new Worker(db, store, config, new MockEngine());
    worker.start();
    gw = createGateway({ db, store, cfg: config });
    await new Promise<void>((r) => gw.server.listen(port, "127.0.0.1", r));
  });
  after(async () => {
    await gw.close();
    await worker.stop(2_000);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ann: Who = { ip: "198.51.100.10", session: randomBytes(16).toString("hex") };

  it("signing up, who am I, the next question, an answer, the review, the board, logging out and in: all the agent's", async () => {
    const nobody = await send("GET", "/api/me", ann);
    assert.deepEqual([nobody.status, nobody.via, nobody.json], [200, "agent", { user: null, progress: null }]);
    const made = await send("POST", "/api/register", ann, { username: "Ann_A", password: PASSWORD });
    assert.deepEqual([made.status, made.via, made.json], [201, "agent", { user: { username: "Ann_A" }, progress: { answered: 0, score: 0, total: 56 } }]);
    assert.match(made.setSession ?? "", /^ia_session=[\w-]+\.[\w-]+; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax$/, "signing up logs them in");
    assert.equal(made.headers.get("cache-control"), "no-store");
    const me = await send("GET", "/api/me", ann);
    assert.deepEqual([me.via, me.json.user], ["agent", { username: "Ann_A" }]);
    const q = await send("GET", "/api/quiz", ann);
    assert.deepEqual([q.status, q.via, q.json.question.id, q.json.question.choices.length], [200, "agent", 1, 4]);
    assert.deepEqual(Object.keys(q.json.question).sort(), ["choices", "id", "image", "image_h", "image_w", "question", "round"], "nothing of the key");
    const key = (store.getRow("questions", 1) as { answer: number; explanation: string });
    const a = await send("POST", "/api/quiz/answer", ann, { question: 1, choice: key.answer });
    assert.deepEqual([a.status, a.via, a.json.correct, a.json.answer], [200, "agent", true, key.answer]);
    const review = await send("GET", "/api/quiz/review", ann);
    assert.deepEqual([review.status, review.via], [200, "agent"]);
    assert.deepEqual(review.json.answers.map((x: { id: number; answer: number; choice: number; correct: boolean; explanation: string }) => [x.id, x.answer, x.choice, x.correct, x.explanation]), [[1, key.answer, key.answer, true, key.explanation]]);
    assert.ok(Array.isArray(review.json.answers[0].choices), "choices as an array, straight from the rows");
    const board = await send("GET", "/api/leaderboard", ann);
    assert.deepEqual([board.status, board.via, board.json], [200, "agent", { players: [{ username: "Ann_A", score: 1, answered: 1, finished: false }], registered: 1, total: 56 }]);
    assert.equal((await send("GET", "/api/leaderboard", { ip: "198.51.100.11" })).via, "cache", "the same answer for the next reader, until a score changes");
    const out = await send("POST", "/api/logout", ann, {});
    assert.deepEqual([out.status, out.via, out.json], [200, "agent", { ok: true }]);
    assert.match(out.setSession ?? "", /^ia_session=; Max-Age=0/);
    assert.equal((await send("GET", "/api/me", ann)).json.user, null);
    assert.equal((await send("GET", "/api/quiz", ann)).status, 401);
    const back = await send("POST", "/api/login", ann, { username: "ann_a", password: PASSWORD });
    assert.deepEqual([back.status, back.via, back.json], [200, "agent", { user: { username: "Ann_A" }, progress: { answered: 1, score: 1, total: 56 } }]);
    assert.ok(back.setSession);
    // the visitor's own activity panel: each request a run, none answered by code
    const act = (await send("GET", "/_ia/activity?limit=50", ann)).json.items as { path: string; handled_by: string; job: object | null }[];
    assert.ok(act.length >= 10);
    assert.deepEqual([...new Set(act.map((x) => x.handled_by))], ["agent"]);
    assert.ok(act.every((x) => x.job), "each with the run that answered it");
  });

  it("a new player's name is the agent's too: a twist on San Francisco, free, and nothing written", async () => {
    const { SF_NAMES } = await import("../src/engine/mock.ts");
    const v: Who = { ip: "198.51.100.30" };
    const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
    const users = () => Number(store.select("SELECT COUNT(*) AS n FROM users", [], 1, true).rows[0].n);
    const had = users();
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const r = await send("GET", "/api/name", v);
      assert.deepEqual([r.status, r.via, Object.keys(r.json)], [200, "agent", ["username"]]);
      assert.match(r.json.username, /^[A-Za-z0-9_]{3,20}$/);
      assert.ok(SF_NAMES.some((n: string) => r.json.username.startsWith(n.slice(0, 18))), r.json.username);
      seen.add(r.json.username);
    }
    assert.equal(users(), had, "suggesting a name makes no account");
    assert.ok((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n > before, "each one a run");
    // A suggestion someone has since taken is never suggested again as it is.
    const taken = [...seen][0];
    assert.equal((await send("POST", "/api/register", { ip: "198.51.100.31" }, { username: taken, password: PASSWORD })).status, 201);
    for (let i = 0; i < 6; i++) assert.notEqual((await send("GET", "/api/name", v)).json.username.toLowerCase(), taken.toLowerCase());
  });

  it("the agent checks what a request must be: nothing was validated on the way to it", async () => {
    const v: Who = { ip: "198.51.100.20" };
    const tries: [string, string, unknown, string | undefined, number][] = [
      ["POST", "/api/register", { username: "x", password: PASSWORD }, undefined, 422],
      ["POST", "/api/register", { username: "valid_name", password: "short" }, undefined, 422],
      ["POST", "/api/register", { username: "valid_name" }, undefined, 422],
      ["POST", "/api/register", { username: "Ann_A", password: PASSWORD }, undefined, 409],
      ["POST", "/api/register", undefined, "{not json", 400],
      ["POST", "/api/register", undefined, "[1,2]", 400],
      ["POST", "/api/login", { username: "ann_a" }, undefined, 400],
      ["POST", "/api/login", undefined, "username=ann_a&password=whatever12", 400],
      ["POST", "/api/quiz/answer", { question: 1, choice: 0 }, undefined, 401],
      ["GET", "/api/quiz", undefined, undefined, 401],
      ["GET", "/api/quiz/review", undefined, undefined, 401],
      ["GET", "/api/nothing-here", undefined, undefined, 404],
    ];
    for (const [method, p, body, raw, want] of tries) {
      const r = await send(method, p, v, body, raw);
      assert.deepEqual([r.status, r.via], [want, "agent"], `${method} ${p} ${raw ?? JSON.stringify(body)}: ${r.text}`);
      assert.equal(r.setSession, null);
    }
    const logged: Who = { ip: "198.51.100.21" };
    await send("POST", "/api/register", logged, { username: "val_b", password: PASSWORD });
    for (const [body, want] of [[{ question: "1", choice: 0 }, 400], [{ question: 1, choice: 9 }, 422], [{ question: 99, choice: 0 }, 422], [{ question: 3, choice: 0 }, 409]] as [unknown, number][]) {
      assert.equal((await send("POST", "/api/quiz/answer", logged, body)).status, want, JSON.stringify(body));
    }
  });

  it("a wrong password and a name nobody has get the same answer; neither sets a cookie", async () => {
    const v: Who = { ip: "198.51.100.30" };
    const wrong = await send("POST", "/api/login", v, { username: "Ann_A", password: "not her password" });
    const unknown = await send("POST", "/api/login", v, { username: "nobody_at_all", password: "not her password" });
    const odd = await send("POST", "/api/login", v, { username: "' OR '1'='1", password: "x" });
    for (const r of [wrong, unknown, odd]) assert.deepEqual([r.status, r.via, r.text, r.setSession], [401, "agent", '{"error":"Wrong username or password."}', null]);
    assert.equal((await send("GET", "/api/me", v)).json.user, null);
  });

  it("a failed login, or a sign-up for a taken name, shows its sender nothing about the account it named", async () => {
    const v: Who = { ip: "198.51.100.35", session: randomBytes(16).toString("hex") };
    assert.equal((await send("POST", "/api/login", v, { username: "Ann_A", password: "a guess at hers" })).status, 401);
    assert.equal((await send("POST", "/api/register", v, { username: "ann_a", password: PASSWORD })).status, 409);
    // a second account from Ann's own address: the run asks which accounts came from it
    const sib: Who = { ip: ann.ip, ua: "Mozilla/5.0 (someone else in the house)", session: randomBytes(16).toString("hex") };
    assert.equal((await send("POST", "/api/register", sib, { username: "sibling_d", password: PASSWORD })).status, 201);
    // Their own Activity panel shows every step of their own runs, tool results included. The
    // one who named Ann sees nothing of her row; the one at her address sees nothing of her at all
    // (what a run writes about its own visitor's new account is theirs to see, as before).
    const named = await send("GET", "/_ia/activity?limit=20", v);
    assert.equal(named.json.items.length, 2);
    for (const leaked of ["bot_reason", "bot_score", "signup_client", "signup_user_agent", "last_answer_at", "signup_ip"]) assert.ok(!named.text.includes(leaked), `${leaked} of another player's row in a visitor's own trace`);
    const shared = await send("GET", "/_ia/activity?limit=20", sib);
    assert.ok(!/ann_a/i.test(shared.text), "the other account at this address, by name");
    const steps = (await send("GET", "/_ia/activity?limit=20", sib)).json.items.find((i: { path: string }) => i.path === "/api/register").job.trace as { kind: string; name?: string; result?: string }[];
    assert.equal(steps.find((s) => s.kind === "tool" && s.name === "db_match_sealed")?.result, '{"count":1}', "how many, never who");
  });

  it("the cookie goes to the visitor whose login it was: holding the job's id gets the answer without it", async () => {
    const v: Who = { ip: "198.51.100.40" };
    const r = await send("POST", "/api/login", v, { username: "Ann_A", password: PASSWORD });
    assert.equal(r.status, 200);
    const job = r.headers.get("x-ia-job");
    const mine = await fetch(`${base}/_ia/jobs/${job}`, { headers: { "user-agent": "Mozilla/5.0 (accounts test)", "x-real-ip": v.ip } });
    assert.ok(mine.headers.getSetCookie().some((c) => c.startsWith("ia_session=")), "the same visitor, polling a slow login, gets it");
    const theirs = await fetch(`${base}/_ia/jobs/${job}`, { headers: { "user-agent": "curl/8 (someone else)", "x-real-ip": "203.0.113.99" } });
    assert.equal(theirs.status, 200);
    assert.deepEqual(theirs.headers.getSetCookie().filter((c) => c.startsWith("ia_session=")), []);
  });

  it("a right password after a run of guesses is a guessed one: not let in, the visitor turned away, the owner told", async () => {
    const guesser: Who = { ip: "203.0.113.50", ua: "python-requests/2.32 (guesser)" };
    await send("POST", "/api/register", { ip: "198.51.100.51" }, { username: "target_c", password: "the right one 42" });
    for (let i = 0; i < 8; i++) assert.equal((await send("POST", "/api/login", guesser, { username: "target_c", password: `guess number ${i}` })).status, 401);
    const hit = await send("POST", "/api/login", guesser, { username: "target_c", password: "the right one 42" });
    assert.deepEqual([hit.status, hit.text, hit.setSession], [401, '{"error":"Wrong username or password."}', null], "the same answer as a wrong one");
    gw.refresh();
    const next = await send("GET", "/api/me", guesser);
    assert.deepEqual([next.status, next.via], [403, "blocked"]);
    const esc = db.prepare("SELECT severity, subject FROM escalations ORDER BY id DESC LIMIT 1").get() as { severity: string; subject: string };
    assert.deepEqual([esc.severity, esc.subject], ["high", "A guessed password for target_c"]);
    // the account's own player, from their own browser, still gets in
    const owner: Who = { ip: "198.51.100.52" };
    assert.equal((await send("POST", "/api/login", owner, { username: "target_c", password: "the right one 42" })).status, 200);
  });

  it("nothing about a password is kept: not in a job, a trace, the activity log or the app's data", async () => {
    const jobs = db.prepare("SELECT request, response, trace, sealed FROM jobs").all() as { request: string; response: string | null; trace: string | null; sealed: string | null }[];
    const acts = db.prepare("SELECT body, response FROM activity").all();
    const text = JSON.stringify([jobs, acts]);
    for (const secret of [PASSWORD, "the right one 42", "not her password", "guess number", "whatever12"]) assert.ok(!text.includes(secret), `"${secret}" is stored`);
    assert.ok(jobs.every((j) => j.sealed === null), "a finished job lets go of what came sealed with it");
    assert.ok(!/ia_session=[\w-]{20,}\.[\w-]{20,}/.test(text), "no session cookie in a job record either: only who was logged in");
    assert.match(String((store.getRow("users", "ann_a") as { password_hash: string }).password_hash), /^scrypt\$16384\$8\$1\$/);
    // what the model read of each login's body: the password field says [redacted]
    const bodies = jobs.map((j) => JSON.parse(j.request) as { path: string; body: string | null }).filter((r) => r.path === "/api/login" && r.body?.includes("password"));
    assert.ok(bodies.length >= 10);
    for (const r of bodies) assert.match(r.body!, /"password":"\[redacted\]"|password=\[redacted\]/);
  });
});
