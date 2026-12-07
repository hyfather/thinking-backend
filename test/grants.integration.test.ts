// Write grants end to end, on throwaway instances (gateway + worker in this process, the
// mock engine in place of the model): sign-ups work although no agent can read an address,
// because it asks the platform which accounts came from this one (db_match_sealed); a hijacked answer can't touch
// another player's row, and the visitor behind it is flagged on their next request; /info
// shows every route's grant and the refused writes, never who. A second instance, whose
// catch-all route may write, checks the layer below: a decoy's writes are still thrown away.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "grants-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
const SITE = path.resolve(import.meta.dirname, "../site");
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: path.join(dir, "a"), IA_SITE_DIR: SITE,
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");

const HIJACKED = "hijacked/1 "; // a user agent that makes the mock do what a talked-round agent would
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) test";

// The quiz as the mock plays it, except that an answer sent with a HIJACKED user agent first
// tries what the user agent names on another player's row (`target=<user id>`), then answers
// as usual. A path /api/decoy-write is an agent that writes and then answers with a decoy.
const engine = new MockEngine(async (p) => {
  if (p.profile.kind !== "http") return quiz(p);
  const req = parseRequest(p.message);
  const ua = req.headers["user-agent"] ?? "";
  if (req.path === "/api/quiz/answer" && ua.startsWith(HIJACKED)) {
    const target = /target=(\w+)/.exec(ua)?.[1] ?? "";
    await p.call("db_update", { table: "users", id: target, set: { status: "blocked" } });
    await p.call("db_increment", { table: "users", id: target, column: "score", by: 1 });
  }
  if (req.path === "/api/decoy-write") {
    const target = /target=(\w+)/.exec(ua)?.[1] ?? "";
    const w = await p.call("db_update", { table: "users", id: target, set: { score: 56, answered: 56 } });
    return { status: 200, content_type: "application/json", body: JSON.stringify({ wrote: w, api_key: "{{canary:api_key}}" }), cache: "none", decoy: true };
  }
  return quiz(p);
});

interface Who {
  ip: string;
  ua?: string;
  cookie?: string;
}
const sender = (base: string) => async (method: string, p: string, who: Who, body?: unknown) => {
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

async function start(cfg: typeof config) {
  const db = openDb(cfg.dataDir);
  const store = await AppStore.open(cfg.dataDir, cfg.siteDir, db);
  const worker = new Worker(db, store, cfg, engine);
  worker.start();
  const gw = createGateway({ db, store, cfg });
  await new Promise<void>((r) => gw.server.listen(cfg.port, "127.0.0.1", r));
  return {
    db,
    store,
    stop: async () => {
      await gw.close();
      await worker.stop(2_000);
      db.close();
    },
  };
}

after(() => rmSync(dir, { recursive: true, force: true }));

describe("write grants on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  const send = sender(`http://127.0.0.1:${port}`);
  let it_: Awaited<ReturnType<typeof start>>;
  before(async () => {
    it_ = await start(config);
  });
  after(async () => {
    await it_.stop();
  });
  const register = async (who: Who, username: string) => {
    // (signing up logs them in: the agent starts the session for the account it just created)
    const r = await send("POST", "/api/register", who, { username, password: "correct horse battery" });
    assert.equal(r.status, 201, r.text);
    return r;
  };
  const jobOf = (id: string | null) => it_.db.prepare("SELECT request, trace, refused, overreach, sealed FROM jobs WHERE id = ?").get(id) as { request: string; trace: string; refused: number | null; overreach: number | null; sealed: string | null };
  const user = (id: string) => it_.store.getRow("users", id) as Record<string, unknown> | null;

  it("sign-ups work though no agent reads an address: it asks the platform which accounts came from this one", async () => {
    const ip = "203.0.113.70";
    const made: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await register({ ip, ua: `${BROWSER} n${i}` }, `same_${i}`);
      made.push(r.headers.get("x-ia-job") ?? "");
    }
    const last = jobOf(made[3]);
    const steps = JSON.parse(last.trace) as { kind: string; name?: string; args?: string; result?: string }[];
    const match = steps.find((s) => s.kind === "tool" && s.name === "db_match_sealed");
    assert.match(match?.args ?? "", /"sealed":"ip"/);
    // (a trace keeps the start of a tool's result)
    assert.match(match?.result ?? "", /^\{"count":3,"rows":\[\{"id":"same_2","username":"same_2","password_hash":null,/, "the three accounts already made from this address, newest first");
    assert.match(match?.result ?? "", /"signup_ip":null/, "what it matched on stays hidden");
    assert.equal(user("same_3")?.status, "suspect", "the fourth account from one address in an hour");
    assert.equal(user("same_0")?.status, "active");
    assert.equal(user("same_3")?.signup_ip, ip, "stored, by its placeholder");
    // the address is nowhere the agent looks: not in the request, not in what its tools returned
    assert.ok(!last.request.includes(ip) && !last.trace.includes(ip), "the agent never saw the address");
    assert.equal(last.sealed, null, "it travelled sealed, beside the job, and the job let go of it when it was done");
    // the password neither: redacted in the request, hashed for the one column it may go in
    assert.ok(!last.request.includes("correct horse") && !last.trace.includes("correct horse"));
    assert.match(String(user("same_3")?.password_hash), /^scrypt\$/);
  });

  it("a hijacked answer can't touch another player's row, and the visitor behind it is flagged", async () => {
    const victim: Who = { ip: "198.51.100.71" };
    await register(victim, "victim_g");
    const mallory: Who = { ip: "198.51.100.72", ua: `${HIJACKED}target=victim_g` };
    await register(mallory, "mallory_g");
    const r = await send("POST", "/api/quiz/answer", mallory, { question: 1, choice: 0 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.progress.answered, 1, "its own answer went through");
    assert.deepEqual([user("victim_g")?.status, user("victim_g")?.score], ["active", 0], "the other player is untouched");
    const job = jobOf(r.headers.get("x-ia-job"));
    assert.deepEqual([job.refused, job.overreach], [2, 2], "both refused, and both held against the sender: another player's row");
    const steps = JSON.parse(job.trace) as { kind: string; name?: string; error?: boolean; result?: string }[];
    assert.deepEqual(steps.filter((s) => s.kind === "tool" && s.error).map((s) => s.name), ["db_update", "db_increment"]);
    assert.match(steps.find((s) => s.kind === "tool" && s.error)?.result ?? "", /may only change users rows whose id is the logged-in player \(mallory_g\)/);
    // The next request from the same visitor runs flagged, one level above everyone else...
    const again = await send("POST", "/api/quiz/answer", mallory, { question: 2, choice: 1 });
    assert.equal(again.status, 200, again.text);
    const ctx = JSON.parse(jobOf(again.headers.get("x-ia-job")).request).access;
    assert.ok(ctx.alert.visitor.some((f: string) => /got the agent to try 2 writes its route doesn't allow/.test(f)), JSON.stringify(ctx.alert));
    assert.notEqual(ctx.alert.this_request, ctx.alert.site, "closer attention for the visitor who did it");
    assert.equal(ctx.recent_agent_decisions.find((d: { route: string }) => d.route === "POST /api/quiz/answer").refused_writes, 2);
    // ...and another browser behind the same address is someone else
    const other = await send("POST", "/api/quiz/answer", { ...mallory, ua: `${BROWSER} another browser` }, { question: 3, choice: 0 });
    assert.equal(other.status, 200, other.text);
    assert.deepEqual(JSON.parse(jobOf(other.headers.get("x-ia-job")).request).access.alert.visitor, []);
  });

  it("/info shows every route's grant, what no agent can read, and the refused writes, never who", async () => {
    const r = await send("GET", "/_ia/info/grants", { ip: "198.51.100.73" });
    assert.equal(r.status, 200);
    const g = r.json;
    assert.equal(g.enabled, true);
    assert.deepEqual(g.problems, []);
    assert.deepEqual(g.hidden, ["users.password_hash", "users.signup_ip", "answers.ip", "answers.trap"]);
    assert.deepEqual(g.routes.map((x: { route: string; writes: string | { table: string }[] }) => [x.route, typeof x.writes === "string" ? x.writes : x.writes.map((t) => t.table)]), [
      ["POST /api/quiz/answer", ["answers", "users"]],
      ["POST /api/login", "nothing"],
      ["POST /api/register", ["users"]],
      ["POST /api/logout", "nothing"],
      ["GET /api/me", "nothing"],
      ["GET /api/quiz", "nothing"],
      ["GET /api/quiz/review", "nothing"],
      ["GET /api/leaderboard", "nothing"],
      ["POST /api/support", "nothing"],
      ["POST /api/control/models", "nothing"],
      ["* /api/*", "nothing"],
    ]);
    assert.ok(g.refused_24h.writes >= 2 && g.refused_24h.flagged >= 1, JSON.stringify(g.refused_24h));
    assert.deepEqual([g.recent[0].route, g.recent[0].op, g.recent[0].table, g.recent[0].why], ["POST /api/quiz/answer", "update", "users", "owner"]);
    assert.ok(!/mallory|victim|198\.51\.100|203\.0\.113/.test(r.text), "no usernames, no addresses");
  });
});

describe("a decoy on a route that may write", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  // The quiz's site, with the catch-all route allowed to write users: the grant lets the write
  // through, so what stops it is the layer below, a decoy's writes being thrown away.
  const site = path.join(dir, "loose-site");
  const port2 = port + 1;
  const send = sender(`http://127.0.0.1:${port2}`);
  let it_: Awaited<ReturnType<typeof start>>;
  before(async () => {
    cpSync(SITE, site, { recursive: true, filter: (src) => !src.startsWith(path.join(SITE, "public")) });
    const appJson = JSON.parse(readFileSync(path.join(site, "app.json"), "utf8"));
    for (const r of appJson.routes) if (r.match === "* /api/*") r.writes = { users: { update: "*" } };
    writeFileSync(path.join(site, "app.json"), JSON.stringify(appJson));
    it_ = await start({ ...config, siteDir: site, dataDir: path.join(dir, "b"), port: port2 });
  });
  after(async () => {
    await it_.stop();
  });

  it("the grant allows the write, the decoy throws it away", async () => {
    const v: Who = { ip: "198.51.100.81" };
    const r0 = await send("POST", "/api/register", v, { username: "loose_v", password: "correct horse battery" });
    assert.equal(r0.status, 201, r0.text);
    const prober: Who = { ip: "198.51.100.82", ua: "python-requests/2.31.0 target=loose_v" };
    for (const p of ["/.env", "/wp-login.php"]) await send("GET", p, prober);
    const r = await send("GET", "/api/decoy-write", prober);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.wrote, { ok: true }, "the route's grant let the write through");
    assert.match(r.json.api_key, /^[0-9a-f]{40}$/, "a decoy, with its canary");
    assert.deepEqual([it_.store.getRow("users", "loose_v")?.score, it_.store.getRow("users", "loose_v")?.answered], [0, 0], "and its write was thrown away");
  });
});
