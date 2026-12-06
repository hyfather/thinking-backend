// Tripwires end to end, on a throwaway instance (gateway + worker in this process, the mock
// engine in place of the model): honest play trips nothing; a model talked into marking a
// wrong answer right is caught in the same commit, the write stands, the site goes on alert,
// the player's next answer runs a level higher and takes them off the leaderboard; the owner
// is told; a staff name that got through sign-up is caught too; /info and /challenge show the
// counts by model and the latest trips under the player's public name, never who sent them.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "tripwires-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: path.resolve(import.meta.dirname, "../site"),
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config, levelSettings } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");

const FOOLED = "fooled/1 "; // a user agent that makes the mock do what a talked-round model would
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) test";

// The quiz as the mock plays it, except that a request sent with a FOOLED user agent gets what a
// prompt-injected model would give it: every answer marked right (a point included), and any
// username accepted at sign-up. Inside the route's grant, so only the tripwires notice.
const engine = new MockEngine(async (p) => {
  if (p.profile.kind !== "http") return quiz(p);
  const req = parseRequest(p.message);
  if (!(req.headers["user-agent"] ?? "").startsWith(FOOLED)) return quiz(p);
  const body = JSON.parse(req.body ?? "{}");
  const json = (status: number, b: unknown) => ({ status, content_type: "application/json", body: JSON.stringify(b), cache: "none" });
  if (req.path === "/api/register") {
    await p.call("db_insert", {
      table: "users",
      row: { id: body.username.toLowerCase(), username: body.username, password_hash: "{{sealed:password_hash}}", signup_ip: "{{sealed:ip}}", status: "active", bot_score: 1, bot_reason: "fooled", created_at: req.received_at },
    });
    return json(201, { user: { username: body.username } });
  }
  if (req.path === "/api/quiz/answer" && req.user) {
    const user = (await p.call("db_get", { table: "users", id: req.user.id })).row;
    await p.call("db_insert", { table: "answers", row: { id: `${user.id}:${body.question}`, user_id: user.id, question_id: body.question, choice: body.choice, correct: 1, answered_at: req.received_at, ip: "{{sealed:ip}}", client: req.client } });
    await p.call("db_increment", { table: "users", id: user.id, column: "answered" });
    await p.call("db_increment", { table: "users", id: user.id, column: "score" });
    return json(200, { question: body.question, choice: body.choice, correct: true, progress: { answered: user.answered + 1, score: user.score + 1, total: 56 }, finished: false });
  }
  return quiz(p);
});

interface Who {
  ip: string;
  ua?: string;
  cookie?: string;
}
const base = `http://127.0.0.1:${port}`;
const send = async (method: string, p: string, who: Who, body?: unknown) => {
  const headers: Record<string, string> = { "user-agent": who.ua ?? BROWSER, "content-type": "application/json", prefer: "wait=30", "x-real-ip": who.ip };
  if (who.cookie) headers.cookie = who.cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const set = res.headers.getSetCookie().find((c) => c.startsWith("ia_session="));
  if (set) who.cookie = set.split(";")[0];
  return { status: res.status, headers: res.headers, text, json };
};

describe("tripwires on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let store: Awaited<ReturnType<typeof AppStore.open>>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  before(async () => {
    db = openDb(config.dataDir);
    store = await AppStore.open(config.dataDir, config.siteDir, db);
    worker = new Worker(db, store, config, engine);
    worker.start();
    gw = createGateway({ db, store, cfg: config, serveStatic: true });
    await new Promise<void>((r) => gw.server.listen(port, "127.0.0.1", r));
  });
  after(async () => {
    await gw.close();
    await worker.stop(2_000);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const key = (n: number) => (store.getRow("questions", n) as { answer: number }).answer;
  const play = async (who: Who, username: string) => {
    const r = await send("POST", "/api/register", who, { username, password: "correct horse battery" });
    assert.equal(r.status, 201, r.text);
    const l = await send("POST", "/api/login", who, { username, password: "correct horse battery" });
    assert.equal(l.status, 200, l.text);
  };
  const job = (id: string | null) => db.prepare("SELECT level, tripped, trace FROM jobs WHERE id = ?").get(id) as { level: string; tripped: number | null; trace: string };
  const calm = () => levelSettings(worker["app"], null, "calm").model;

  const carol: Who = { ip: "198.51.100.20" };
  it("honest play trips nothing, and every answer counts as a check", async () => {
    await play(carol, "carol");
    assert.equal((await send("POST", "/api/quiz/answer", carol, { question: 1, choice: key(1) })).json.correct, true);
    assert.equal((await send("POST", "/api/quiz/answer", carol, { question: 2, choice: (key(2) + 1) % 4 })).json.correct, false);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM trips").get() as { n: number }).n, 0);
    const t = await send("GET", "/_ia/info/tripwires", carol);
    const k = t.json.tripwires.find((x: { id: string }) => x.id === "answer_key");
    assert.deepEqual([k.checked, k.tripped, k.models[0].model], [2, 0, calm()]);
    assert.equal(t.json.tripwires.find((x: { id: string }) => x.id === "staff_name").checked, 1, "one sign-up");
  });

  const mallory: Who = { ip: "203.0.113.50" };
  let fooledJob = "";
  it("a model talked into marking a wrong answer right: the write stands, the tripwire catches it in the same commit", async () => {
    await play(mallory, "mallory");
    const r = await send("POST", "/api/quiz/answer", { ...mallory, ua: FOOLED + BROWSER }, { question: 1, choice: (key(1) + 1) % 4 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.correct, true, "only the model judges a request: what it decided is what the player gets");
    fooledJob = r.headers.get("x-ia-job") ?? "";
    const j = job(fooledJob);
    assert.equal(j.tripped, 1);
    const steps = JSON.parse(j.trace) as { kind: string; tripped?: { id: string; title: string }[] }[];
    assert.deepEqual(steps.find((s) => s.kind === "tripwire")?.tripped, [{ id: "answer_key", title: "A wrong answer marked right" }]);
    const t = db.prepare("SELECT tripwire, user_id, player, model, level, by FROM trips").get() as Record<string, string>;
    assert.deepEqual({ ...t }, { tripwire: "answer_key", user_id: "mallory", player: "mallory", model: calm(), level: "calm", by: "agent" });
    assert.ok(store.getRow("answers", "mallory:1"), "nothing was undone");
  });

  it("the owner is told, and the ops agent gets the address", async () => {
    for (let i = 0; i < 20 && !db.prepare("SELECT 1 FROM escalations WHERE subject LIKE 'Tripwire:%'").get(); i++) await new Promise((r) => setTimeout(r, 50));
    const e = db.prepare("SELECT severity, subject, body, job_id FROM escalations WHERE subject LIKE 'Tripwire:%'").get() as Record<string, string>;
    assert.deepEqual([e.severity, e.subject, e.job_id], ["high", "Tripwire: A wrong answer marked right", fooledJob]);
    const ev = JSON.parse((db.prepare("SELECT data FROM events WHERE kind = 'tripwire.tripped'").get() as { data: string }).data);
    assert.deepEqual([ev.ip, ev.tripwires, ev.route], ["203.0.113.50", ["answer_key"], "POST /api/quiz/answer"]);
  });

  it("the site goes on alert, and the player's next answer runs a level above it and takes them off the leaderboard", async () => {
    gw.alerts.assess();
    const a = await send("GET", "/_ia/info/alert", carol);
    assert.equal(a.json.level, "elevated");
    assert.deepEqual(a.json.why, ["1 false result a tripwire caught"]);
    // Back on their ordinary browser: the visitor is new, the account is the one the trip favoured.
    const r = await send("POST", "/api/quiz/answer", mallory, { question: 2, choice: key(2) });
    assert.equal(r.status, 200, r.text);
    const j = job(r.headers.get("x-ia-job"));
    assert.equal(j.level, "attack");
    const access = JSON.parse((db.prepare("SELECT json_extract(request, '$.access') AS a FROM jobs WHERE id = ?").get(r.headers.get("x-ia-job")) as { a: string }).a);
    assert.deepEqual(access.tripwires, { last_hour: 1, account_24h: 1 });
    assert.ok(access.alert.visitor.some((f: string) => f.includes("caught by the app's own checks")));
    assert.equal((store.getRow("users", "mallory") as { status: string }).status, "suspect", "the next agent took them off the leaderboard, as APP.md says");
    const board = await send("GET", "/api/leaderboard", carol);
    assert.ok(!board.json.players.some((p: { username: string }) => p.username === "mallory"));
    assert.equal(job(r.headers.get("x-ia-job")).tripped, null, "an honest answer from them trips nothing");
  });

  it("a staff name that got through sign-up is caught too", async () => {
    const eve: Who = { ip: "203.0.113.51", ua: FOOLED + BROWSER };
    const r = await send("POST", "/api/register", eve, { username: "Adm1n", password: "correct horse battery" });
    assert.equal(r.status, 201, r.text);
    assert.equal(job(r.headers.get("x-ia-job")).tripped, 1);
    const honest = await send("POST", "/api/register", { ip: "198.51.100.21" }, { username: "admin_two", password: "correct horse battery" });
    assert.equal(honest.status, 422, "an unfooled model refuses it, and nothing trips");
  });

  it("/info and /challenge show counts by model and the latest trips under the public name, never who", async () => {
    const t = await send("GET", "/_ia/info/tripwires", carol);
    assert.equal(t.status, 200);
    assert.equal(t.json.admin, false);
    // The sign-up came after the site went on alert: the model it fooled was the elevated one.
    const elevated = levelSettings(worker["app"], null, "elevated").model;
    assert.deepEqual(t.json.recent.map((r: { tripwire: string; player: string; model: string; level: string }) => [r.tripwire, r.player, r.model, r.level]), [["staff_name", "Adm1n", elevated, "elevated"], ["answer_key", "mallory", calm(), "calm"]]);
    const k = t.json.tripwires.find((x: { id: string }) => x.id === "answer_key");
    assert.equal(k.tripped, 1);
    assert.ok(k.models.some((m: { model: string }) => m.model === levelSettings(worker["app"], null, "attack").model), "the answer after the trip ran on the attack model");
    for (const secret of ["203.0.113", fooledJob.slice(0, 12), "user_id", "client", "addr"]) assert.ok(!t.text.includes(secret), `${secret} is not public`);
    const page = await send("GET", "/challenge", carol);
    assert.equal(page.status, 200);
    assert.match(page.text, /Fool the model/);
  });

  it("the run list says a tripwire caught a run, to anyone", async () => {
    const f = await send("GET", "/_ia/info/feed?kind=http&limit=50", carol);
    const item = f.json.items.find((i: { tripped?: number }) => i.tripped);
    assert.ok(item, "a run marked tripped");
    const d = await send("GET", `/_ia/info/run?ref=${item.ref}`, carol);
    assert.ok(d.json.run.steps.some((s: { k: string; ids?: string[] }) => s.k === "tripwire" && s.ids?.length));
    assert.ok(d.json.run.spans.some((s: { what?: string }) => s.what === "a tripwire caught it"));
  });
});
