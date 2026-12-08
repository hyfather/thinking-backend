// The thinking budget end to end, on a throwaway instance (gateway + worker in this process,
// the mock engine in place of the model, billing a cent a run): every run lands in the
// ledger; a visitor, an address and a visitor whose traffic looks wrong each get their
// allowance and then a 429 that says why and when to come back; joining work already in
// flight stays free; a run cut off without a bill is charged a guess; a low budget keeps a
// raised alert level for the visitors who earned it; the site's own cap stops every new run
// with a 503 and tells the owner; and /info shows the money, never who spent it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query, so sign-ups fail.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "budget-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
const SITE = path.resolve(import.meta.dirname, "../site");
// (before src/config.ts is first imported: it reads the environment once)
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: path.join(dir, "data"), IA_SITE_DIR: SITE, IA_MODELS_FILE: path.join(dir, "models.json"),
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0", IA_JOB_TIMEOUT_MS: "1500",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config, parseJsonc } = await import("../src/config.ts");
// The shipped models, with a budget small enough to reach in a few requests at a cent each.
const models = parseJsonc(readFileSync(path.join(SITE, "models.json"), "utf8")) as Record<string, unknown>;
models.budget = { usd_per_day: 2, usd_per_hour: 1, visitor_usd_per_hour: 0.045, address_usd_per_hour: 0.105, flagged_usd_per_hour: 0.025, tight_pct: 50 };
writeFileSync(path.join(dir, "models.json"), JSON.stringify(models));
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");
const { writeHold } = await import("../src/threat.ts");
const { recordSpend } = await import("../src/budget.ts");

const QUESTION_1 = (JSON.parse(readFileSync(path.join(SITE, "quiz/questions.json"), "utf8")) as { answer: number }[])[0].answer;
const COST = 0.01;

// The quiz as the mock plays it, a cent a run, whatever the request: a login, a lookup and a wrong
// password are a model's runs like any other (no code answers in its place). /api/slow outlasts
// the job timeout; /api/broke does too, after the provider refused it for want of credit.
const engine = new MockEngine(
  async (p) => {
    const at = p.profile.kind === "http" ? parseRequest(p.message).path : "";
    if (at === "/api/broke") p.ctx!.billing = true; // what the engine notes on a billing refusal, then retries
    if (at === "/api/slow" || at === "/api/broke") await new Promise((r) => setTimeout(r, 4000));
    return quiz(p);
  },
  0,
  COST,
);

const base = `http://127.0.0.1:${port}`;
interface Who {
  ip: string;
  ua: string;
  cookie?: string;
  session?: string;
}
let n = 0;
const visitor = (ip: string, ua = `Mozilla/5.0 (test ${++n})`): Who => ({ ip, ua, session: randomBytes(16).toString("hex") });
const send = async (method: string, p: string, w: Who, o: { body?: unknown; headers?: Record<string, string> } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { "x-real-ip": w.ip, "user-agent": w.ua, "content-type": "application/json", prefer: "wait=30", ...(w.cookie ? { cookie: w.cookie } : {}), ...(w.session ? { "x-ia-session": w.session } : {}), ...(o.headers ?? {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const set = res.headers.get("set-cookie");
  if (set?.startsWith("ia_session=")) w.cookie = set.split(";")[0];
  return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
};

describe("the thinking budget on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;

  before(async () => {
    db = openDb(config.dataDir);
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    worker = new Worker(db, store, config, engine);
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

  const spentBy = (w: Who) =>
    db.prepare("SELECT s.* FROM spend s JOIN jobs j ON j.id = s.job_id WHERE json_extract(j.request, '$.headers.user-agent') = ? ORDER BY s.id").all(w.ua) as {
      usd: number;
      client: string;
      addr: string;
      flagged: number;
      level: string;
      estimated: number;
      kind: string;
    }[];
  // (signing up logs them in: one run)
  const register = (w: Who, name: string) => send("POST", "/api/register", w, { body: { username: name, password: "longenough1" } });
  // Requests for API paths the quiz doesn't have: each one an agent run (a 404 nobody caches).
  let path404 = 0;
  const nothing = (w: Who) => send("GET", `/api/nothing-${++path404}`, w);
  const refresh = () => gw.budget.refresh();

  const alice = visitor("198.51.100.20");
  it("bills every run to the ledger: who, from where, at what level", async () => {
    assert.equal((await register(alice, "alice_b")).status, 201);
    const r = await send("POST", "/api/quiz/answer", alice, { body: { question: 1, choice: QUESTION_1 }, headers: { "idempotency-key": "alice-q1" } });
    assert.equal(r.status, 200);
    const rows = spentBy(alice);
    assert.equal(rows.length, 2);
    for (const s of rows) {
      assert.equal(s.usd, COST);
      assert.match(s.client, /^[a-f0-9]{32}$/);
      assert.match(s.addr, /^[a-f0-9]{16}$/);
      assert.deepEqual([s.flagged, s.level, s.estimated, s.kind], [0, "calm", 0, "http"]);
    }
  });

  it("past a visitor's allowance: 429, why, and when to come back; only an answer a model already gave carries on", async () => {
    // someone else reads the leaderboard: a model's answer, kept until a score changes
    const zed = visitor("198.51.100.99");
    const first = await send("GET", "/api/leaderboard", zed);
    assert.deepEqual([first.status, first.headers.get("x-ia-path")], [200, "agent"]);
    // 0.02 spent: two more runs fit under 0.045, a third doesn't
    assert.equal((await nothing(alice)).status, 404);
    assert.equal((await nothing(alice)).status, 404);
    refresh();
    const r = await nothing(alice);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("x-ia-path"), "budget");
    const after = Number(r.headers.get("retry-after"));
    assert.ok(after > 0 && after <= 3600, `Retry-After ${after}`);
    assert.equal(r.json.budget.scope, "visitor");
    assert.match(r.json.error, /share of the model's time/);
    const total = spentBy(alice).reduce((a, s) => a + s.usd, 0);
    assert.ok(total <= 0.045 + 1e-9, `spent ${total}`);
    // the same for a write that needs the agent
    assert.equal((await send("POST", "/api/quiz/answer", alice, { body: { question: 2, choice: 0 } })).status, 429);
    // and for a lookup: who they are and their next question are a model's answers too
    assert.equal((await send("GET", "/api/me", alice)).status, 429);
    assert.equal((await send("GET", "/api/quiz", alice)).status, 429);
    // what a model already answered for everyone is still there: no run, nothing spent
    const board = await send("GET", "/api/leaderboard", alice);
    assert.deepEqual([board.status, board.headers.get("x-ia-path")], [200, "cache"]);
  });

  it("retrying a write with the same Idempotency-Key is free: the original answer, never a refusal", async () => {
    const r = await send("POST", "/api/quiz/answer", alice, { body: { question: 1, choice: QUESTION_1 }, headers: { "idempotency-key": "alice-q1" } });
    assert.equal(r.status, 200);
    assert.equal(r.json.correct, true);
  });

  it("the activity panel shows the refusal and its reason", async () => {
    const a = await send("GET", "/_ia/activity", alice);
    const refused = a.json.items.find((it: { handled_by: string }) => it.handled_by === "budget");
    assert.ok(refused, "a budget refusal in the visitor's own activity");
    assert.equal(refused.status, 429);
    assert.match(refused.response, /share of the model's time/);
  });

  it("another browser at the same address has its own allowance, until the address's runs out", async () => {
    const bob = visitor(alice.ip); // a new user agent: a new visitor id, the same address
    assert.equal((await register(bob, "bob_b")).status, 201); // the address: 0.05
    for (let i = 0; i < 3; i++) assert.equal((await nothing(bob)).status, 404); // bob: 0.04, the address: 0.08
    const r = await nothing(bob);
    assert.deepEqual([r.status, r.json.budget.scope], [429, "visitor"]);
    const carol = visitor(alice.ip);
    assert.equal((await nothing(carol)).status, 404); // 0.09
    assert.equal((await nothing(carol)).status, 404); // 0.10
    const c = await nothing(carol); // 0.11 > 0.105, though carol has spent 0.02 of her 0.045
    assert.deepEqual([c.status, c.json.budget.scope], [429, "address"]);
    assert.match(c.json.error, /your address/);
  });

  it("a visitor whose traffic looks wrong gets the smaller allowance, on a stronger model", async () => {
    const dave = visitor("203.0.113.40", "python-requests/2.31.0");
    assert.equal((await send("GET", "/api/.env", dave)).status, 404); // a scanner's path: 0.01, and flagged from here on
    assert.equal((await nothing(dave)).status, 404); // 0.02 of the flagged 0.025
    const r = await nothing(dave);
    assert.deepEqual([r.status, r.json.budget.scope], [429, "visitor"]);
    const rows = spentBy(dave);
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[0].flagged, rows[0].level], [0, "calm"]);
    assert.deepEqual([rows[1].flagged, rows[1].level], [1, "elevated"]);
  });

  it("a run cut off without a bill is charged the recent average, marked as a guess", async () => {
    const erin = visitor("198.51.100.30");
    const r = await send("GET", "/api/slow", erin);
    assert.equal(r.status, 504);
    const rows = spentBy(erin);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].estimated, 1);
    assert.ok(Math.abs(rows[0].usd - COST) < 1e-9, String(rows[0].usd));
  });

  it("a run the provider refused for want of credit costs nothing, even once it times out", async () => {
    const fay = visitor("198.51.100.31");
    for (let i = 0; i < 6; i++) assert.equal((await send("GET", "/api/broke", fay)).status, 504);
    assert.equal(spentBy(fay).length, 0);
    // ...so the outage leaves the visitor's allowance as it was
    assert.equal((await send("GET", "/api/me", fay)).status, 200);
  });

  it("while the budget is tight, a level the signals raised reaches only the visitors who earned it", async () => {
    // Half the hour's budget gone (tight_pct 50)...
    recordSpend(db, { job_id: "synthetic", kind: "http", client: "synthetic", addr: "synthetic", flagged: false, level: "calm", model: "mock", usd: 0.45, estimated: false });
    assert.equal(refresh().state, "tight");
    // ...and ten wrong passwords from one address put the site on alert. Each guess is a model's
    // run, a cent of the guesser's own allowance, and after three refusals the smaller, flagged
    // one: three guesses a browser, so it takes four of them.
    for (let i = 0; i < 10; i++) {
      const guesser = visitor("203.0.113.80", `python-requests/2.31.${Math.floor(i / 3)}`);
      assert.equal((await send("POST", "/api/login", guesser, { body: { username: "alice_b", password: `guess-${i}-wrong` } })).status, 401);
    }
    const a = gw.alerts.assess();
    assert.deepEqual([a.level, a.source], ["elevated", "signals"]);
    const frank = visitor("198.51.100.50");
    const fr = await register(frank, "frank_b");
    assert.equal(fr.status, 201, JSON.stringify(fr.json));
    const fj = db.prepare("SELECT level, json_extract(request, '$.access.alert') AS a FROM jobs WHERE json_extract(request, '$.body') LIKE '%frank_b%'").get() as { level: string; a: string };
    assert.equal(fj.level, "calm");
    assert.deepEqual([JSON.parse(fj.a).site, JSON.parse(fj.a).budget_focus], ["elevated", true]);
    // flagged by a scanner's path of its own
    const gus = visitor("203.0.113.60", "python-requests/2.31.0");
    assert.equal((await send("GET", "/api/.env", gus)).status, 404);
    assert.equal((await register(gus, "gus_b")).status, 201);
    const gj = db.prepare("SELECT level FROM jobs WHERE json_extract(request, '$.body') LIKE '%gus_b%'").get() as { level: string };
    assert.equal(gj.level, "attack");
    // A level the ops agent raised on purpose (it saw what the per-visitor flags miss) reaches everyone.
    writeHold(db, "floor", { level: "attack", until: Date.now() + 60_000, by: "ops:test", reason: "test" });
    assert.equal(gw.alerts.assess().source, "ops");
    const ida = visitor("198.51.100.55");
    assert.equal((await register(ida, "ida_b")).status, 201);
    const ij = db.prepare("SELECT level FROM jobs WHERE json_extract(request, '$.body') LIKE '%ida_b%'").get() as { level: string };
    assert.equal(ij.level, "attack");
    writeHold(db, "floor", null);
    gw.alerts.assess();
  });

  it("past the site's cap: 503 for everyone with when to come back, the owner told; what a model already answered carries on", async () => {
    assert.equal((await send("GET", "/api/leaderboard", visitor("198.51.100.71"))).status, 200); // a model's answer, kept
    recordSpend(db, { job_id: "synthetic", kind: "http", client: "synthetic", addr: "synthetic", flagged: false, level: "calm", model: "mock", usd: 0.5, estimated: false });
    const p = refresh();
    assert.deepEqual([p.state, p.out_scope], ["out", "hour"]);
    const hal = visitor("198.51.100.70");
    const r = await nothing(hal);
    assert.equal(r.status, 503);
    assert.deepEqual([r.json.budget.scope, r.json.budget.window], ["site", "hour"]);
    assert.match(r.json.error, /this hour's thinking budget \(\$1\)/);
    assert.ok(Number(r.headers.get("retry-after")) > 60);
    assert.equal((await send("GET", "/api/me", hal)).status, 503, "a lookup needs the model too");
    const kept = await send("GET", "/api/leaderboard", hal);
    assert.deepEqual([kept.status, kept.headers.get("x-ia-path")], [200, "cache"]);
    const esc = db.prepare("SELECT severity, subject FROM escalations ORDER BY id DESC LIMIT 1").get() as { severity: string; subject: string } | undefined;
    assert.ok(esc && /Thinking budget spent/.test(esc.subject), "the owner gets a ticket");
    assert.equal(esc!.severity, "high");
  });

  it("/_ia/info/budget: the money and the refusals, never who", async () => {
    await new Promise((r) => setTimeout(r, 2100)); // the public summary is kept for 2 s
    const r = await send("GET", "/_ia/info/budget", visitor("198.51.100.90"));
    assert.equal(r.status, 200);
    const b = r.json;
    assert.deepEqual([b.enabled, b.state], [true, "out"]);
    assert.equal(b.caps.usd_per_hour, 1);
    assert.ok(b.hour.spent >= 1, String(b.hour.spent));
    assert.ok(b.last_24h.flagged > 0 && b.last_24h.requests > 0);
    assert.ok(b.refused_24h.requests >= 5 && b.refused_24h.site >= 1, JSON.stringify(b.refused_24h));
    assert.equal(b.hourly.length, 24);
    const text = JSON.stringify(b);
    for (const id of db.prepare("SELECT DISTINCT client, addr FROM spend").all() as { client: string; addr: string }[]) {
      assert.ok(!text.includes(id.client) && !text.includes(id.addr), "no visitor or address ids");
    }
    for (const ip of ["198.51.100.", "203.0.113."]) assert.ok(!text.includes(ip), "no addresses");
  });
});
