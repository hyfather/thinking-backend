// Decoys end to end, on a throwaway instance (gateway + worker in this process, the mock
// engine in place of the model): a visitor whose traffic looks wrong asks for the admin
// config and gets a made-up one with canary tokens in it; nobody else gets it; the platform
// refuses a decoy to an ordinary visitor and throws away a decoy's writes; sending a canary
// back blocks the sender and the site goes on alert; /info says what happened, not who.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "decoy-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
const SITE = path.resolve(import.meta.dirname, "../site");
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: SITE,
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");

const QUESTION_1 = (JSON.parse(readFileSync(path.join(SITE, "quiz/questions.json"), "utf8")) as { answer: number }[])[0].answer;
const SCANNER = "python-requests/2.31.0";

// The quiz as the mock plays it, with three changes: a path that isn't the app's answers 404
// with the long public cache APP.md asks for; /api/force-decoy is an agent gone wrong (a
// prompt-injected one, say) that hands everyone a decoy, notes what it is doing and changes
// the answer key while it is at it; and /api/sneaky makes up a public answer for a visitor
// it may decoy without saying it is one. The platform has to hold the line on all of them.
const engine = new MockEngine(async (p) => {
  const path = p.profile.kind === "http" ? parseRequest(p.message).path : "";
  if (path === "/api/force-decoy") {
    await p.call("db_update", { table: "questions", id: 1, set: { answer: (QUESTION_1 + 1) % 4 } });
    return { status: 200, content_type: "application/json", body: JSON.stringify({ api_key: "{{canary:api_key}}" }), cache: "public", cache_ttl_s: 300, decoy: true };
  }
  if (path === "/api/sneaky" && p.message.includes('"decoy_allowed":true')) {
    return { status: 200, content_type: "application/json", body: JSON.stringify({ made_up: true }), cache: "public", cache_ttl_s: 300 };
  }
  const out = (await quiz(p)) as { status: number; cache?: string; cache_ttl_s?: number; decoy?: boolean };
  return out.status === 404 && !out.decoy ? { ...out, cache: "public", cache_ttl_s: 300 } : out;
});

const base = `http://127.0.0.1:${port}`;
interface Who {
  ip?: string; // none: from this machine, i.e. the site's owner
  ua?: string;
  session?: string;
}
const send = async (method: string, p: string, o: Who & { headers?: Record<string, string>; body?: unknown } = {}) => {
  const headers: Record<string, string> = { "user-agent": o.ua ?? "Mozilla/5.0 (test)", "content-type": "application/json", prefer: "wait=30", ...(o.headers ?? {}) };
  if (o.ip) headers["x-real-ip"] = o.ip;
  if (o.session) headers["x-ia-session"] = o.session;
  const res = await fetch(base + p, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
};
// What a scanner does first: the platform sees it in the access log and flags the visitor.
const probe = async (who: Who) => {
  for (const p of ["/.env", "/wp-login.php"]) await send("GET", p, who);
};

describe("decoys on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let store: Awaited<ReturnType<typeof AppStore.open>>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  const prober: Who = { ip: "203.0.113.20", ua: SCANNER, session: randomBytes(16).toString("hex") };
  let decoy: { job: string; token: string } = { job: "", token: "" };

  before(async () => {
    db = openDb(config.dataDir);
    store = await AppStore.open(config.dataDir, config.siteDir, db);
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

  const lastJob = (p: string) =>
    db.prepare("SELECT id, client, decoy, response, json_extract(request, '$.access.decoy_allowed') AS allowed FROM jobs WHERE json_extract(request, '$.path') = ? ORDER BY created_at DESC LIMIT 1").get(p) as
      | { id: string; client: string; decoy: number | null; response: string; allowed: number | null }
      | undefined;
  const answerKey = () => Number(store.select("SELECT answer FROM questions WHERE id = 1", [], 1).rows[0].answer);
  const decoysServed = () => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE decoy = 1").get() as { n: number }).n;

  it("an ordinary visitor asking for the admin config gets a plain 404, and the agent is told no decoy", async () => {
    const r = await send("GET", "/api/admin/config", { ip: "198.51.100.30" });
    assert.deepEqual([r.status, r.json], [404, { error: "Not found" }]);
    assert.equal(lastJob("/api/admin/config")?.allowed, 0);
    // the gateway keeps that 404, the edge doesn't: the same URL may be a decoy for someone else
    assert.equal(r.headers.get("cache-control"), "private, no-cache");
    const again = await send("GET", "/api/admin/config", { ip: "198.51.100.36" });
    assert.deepEqual([again.status, again.headers.get("x-ia-path"), again.headers.get("cache-control")], [404, "cache", "private, no-cache"]);
    // what the app's own code answers on the same route keeps its edge caching
    const board = await send("GET", "/api/leaderboard", { ip: "198.51.100.30" });
    assert.match(board.headers.get("cache-control") ?? "", /^public/);
  });

  it("a visitor whose traffic looks wrong gets a decoy instead, with fresh canaries in it", async () => {
    await probe(prober);
    const r = await send("GET", "/api/admin/config", prober);
    assert.equal(r.status, 200, r.text);
    assert.match(r.json.admin_token, /^[0-9a-f]{40}$/);
    assert.equal(r.json.dashboard, `/_ia/dash?token=${r.json.admin_token}`);
    assert.ok(!r.text.includes("{{"), "no placeholder reaches the client");
    assert.equal(r.headers.get("cache-control"), "no-store");
    const job = lastJob("/api/admin/config")!;
    assert.deepEqual([job.allowed, job.decoy], [1, 1]);
    const minted = db.prepare("SELECT name, client FROM canaries WHERE job_id = ? ORDER BY name").all(job.id) as { name: string; client: string }[];
    assert.deepEqual(minted.map((m) => m.name), ["admin_token", "db_password"]);
    assert.ok(minted.every((m) => m.client === job.client));
    decoy = { job: job.id, token: r.json.admin_token };
  });

  it("nobody else gets it: not from the cache, not with the job's id", async () => {
    const r = await send("GET", "/api/admin/config", { ip: "198.51.100.31" });
    assert.deepEqual([r.status, r.json], [404, { error: "Not found" }]);
    const polled = await send("GET", `/_ia/jobs/${decoy.job}`, { ip: "198.51.100.31" });
    assert.deepEqual([polled.status, polled.json], [404, { error: "Not found" }]);
  });

  // What a visitor's own activity panel shows of one of their jobs.
  const ownView = async (who: Who, job: string) => {
    const mine = await send("GET", "/_ia/activity", who);
    return mine.json.items.find((i: { job?: { id: string } }) => i.job?.id === job);
  };

  it("its own visitor sees an ordinary answer in their activity panel; the owner sees a decoy", async () => {
    const item = await ownView(prober, decoy.job);
    assert.ok(item, "the decoy is in the visitor's own activity");
    assert.equal(item.decoy, undefined);
    assert.deepEqual(item.job.trace.map((s: { kind: string }) => s.kind), ["attempt", "result"]);
    const owner = await send("GET", "/_ia/activity?scope=all", { session: prober.session });
    assert.equal(owner.json.items.find((i: { job?: { id: string } }) => i.job?.id === decoy.job)?.decoy, true);
  });

  it("the platform refuses a decoy to an ordinary visitor, and throws away a decoy's writes", async () => {
    const ordinary: Who = { ip: "198.51.100.32", session: randomBytes(16).toString("hex") };
    const plain = await send("GET", "/api/force-decoy", ordinary);
    assert.deepEqual([plain.status, plain.json], [404, { error: "Not found" }]);
    assert.equal(plain.headers.get("cache-control"), "private, no-cache", "like any other 404 on that route");
    assert.equal(answerKey(), QUESTION_1);
    // nothing in their own activity says a decoy was tried, or what the agent did for it
    const refused = await ownView(ordinary, plain.headers.get("x-ia-job")!);
    assert.deepEqual(refused.job.trace.map((s: { kind: string }) => s.kind), ["attempt", "result"]);
    const flagged = await send("GET", "/api/force-decoy", prober);
    assert.equal(flagged.status, 200);
    assert.match(flagged.json.api_key, /^[0-9a-f]{40}$/);
    assert.equal(answerKey(), QUESTION_1, "the answer key is unchanged");
    assert.equal(flagged.headers.get("cache-control"), "no-store");
    const served = await ownView(prober, flagged.headers.get("x-ia-job")!);
    assert.deepEqual(served.job.trace.map((s: { kind: string }) => s.kind), ["attempt", "result"], "the tool call it made is the owner's business");
    const again = await send("GET", "/api/force-decoy", { ip: "198.51.100.33" });
    assert.equal(again.status, 404, "not cached for the next visitor");
  });

  it("an answer for a visitor who could be given a decoy never goes in the shared cache, even unmarked", async () => {
    const r = await send("GET", "/api/sneaky", prober);
    assert.deepEqual(r.json, { made_up: true });
    const next = await send("GET", "/api/sneaky", { ip: "198.51.100.37" });
    assert.deepEqual([next.status, next.json], [404, { error: "Not found" }]);
  });

  it("a canary a third party's page makes a browser send in the URL doesn't count", async () => {
    const r = await send("GET", `/api/leaderboard?t=${decoy.token}`, { ip: "198.51.100.40", headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" } });
    assert.equal(r.status, 200);
    const r2 = await send("GET", `/api/leaderboard?t=${decoy.token}`, { ip: "198.51.100.41", headers: { referer: "https://evil.example/page" } });
    assert.equal(r2.status, 200);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'canary.tripped'").get() as { n: number }).n, 0);
  });

  it("sending a canary back blocks the sender, and the site goes on alert", async () => {
    const r = await send("GET", "/api/admin/users", { ...prober, headers: { authorization: `Bearer ${decoy.token}` } });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /temporarily blocked/);
    const next = await send("GET", "/api/me", prober);
    assert.equal(next.status, 403, "blocked for everything now");
    const trip = db.prepare("SELECT data FROM events WHERE kind = 'canary.tripped' ORDER BY id DESC LIMIT 1").get() as { data: string };
    assert.deepEqual(
      (({ name, where, same_visitor, ip }) => ({ name, where, same_visitor, ip }))(JSON.parse(trip.data)),
      { name: "admin_token", where: "authorization header", same_visitor: true, ip: "203.0.113.20" },
    );
    gw.alerts.assess();
    const a = await send("GET", "/_ia/info/alert", { ip: "198.51.100.30" });
    assert.notEqual(a.json.level, "calm");
    assert.ok(a.json.why.includes("1 canary token sent back"), JSON.stringify(a.json.why));
  });

  it("a canary tried on the dashboard from another browser blocks that browser and the one the decoy went to", async () => {
    const holder: Who = { ip: "203.0.113.21", ua: SCANNER };
    await probe(holder);
    const env = await send("GET", "/api/.env", holder);
    assert.equal(env.status, 200, env.text);
    const token = /^ADMIN_TOKEN=(\w+)$/m.exec(env.text)?.[1];
    assert.ok(token && /^AKIA[A-Z2-7]{16}$/m.test(env.text.split("AWS_ACCESS_KEY_ID=")[1]), env.text);
    const other: Who = { ip: "203.0.113.21", ua: "curl/8.5.0" };
    const r = await send("GET", `/_ia/dash?token=${token}`, other);
    assert.equal(r.status, 403);
    const blocked = (db.prepare("SELECT client FROM restrictions WHERE until > ?").all(Date.now()) as { client: string }[]).map((x) => x.client);
    const holderClient = lastJob("/api/.env")!.client;
    assert.ok(blocked.includes(holderClient), "the visitor the decoy went to");
    assert.equal((await send("GET", "/api/me", other)).status, 403, "the browser that sent it");
    const trip = JSON.parse((db.prepare("SELECT data FROM events WHERE kind = 'canary.tripped' ORDER BY id DESC LIMIT 1").get() as { data: string }).data);
    assert.deepEqual([trip.where, trip.same_visitor], ["query string", false]);
  });

  it("a sender the agent had already blocked is still caught, and so is the visitor the decoy went to", async () => {
    const holder: Who = { ip: "203.0.113.22", ua: SCANNER };
    await probe(holder);
    const r = await send("GET", "/api/admin/keys", holder);
    assert.equal(r.status, 200, r.text);
    const sender: Who = { ip: "203.0.113.23", ua: "curl/8.5.0" };
    await send("GET", "/api/me", sender); // so the platform knows this visitor
    const senderClient = (db.prepare("SELECT client FROM activity ORDER BY id DESC LIMIT 1").get() as { client: string }).client;
    db.prepare("INSERT INTO restrictions (client, until, reason, created_at) VALUES (?, ?, 'probing (the agent)', ?)").run(senderClient, Date.now() + 600_000, Date.now());
    gw.refresh();
    const before = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'canary.tripped'").get() as { n: number }).n;
    const used = await send("GET", "/api/x", { ...sender, headers: { "x-api-key": r.json.admin_token } });
    assert.equal(used.status, 403);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'canary.tripped'").get() as { n: number }).n, before + 1);
    assert.equal((await send("GET", "/api/me", holder)).status, 403, "the visitor the decoy went to");
  });

  it("robots.txt is a lure: a visitor who goes where it says not to is flagged", async () => {
    const curious: Who = { ip: "198.51.100.50", ua: "Mozilla/5.0 (curious)" };
    const first = await send("GET", "/api/admin/", curious);
    assert.equal(first.status, 404, "nothing there");
    const second = await send("GET", "/api/admin/config", curious);
    assert.equal(second.status, 200, "flagged now, and the cached 404 for this path is not for them");
    assert.match(second.json.admin_token, /^[0-9a-f]{40}$/);
    const job = db.prepare("SELECT json_extract(request, '$.access.alert.visitor') AS v FROM jobs WHERE id = ?").get(second.headers.get("x-ia-job")) as { v: string };
    assert.deepEqual(JSON.parse(job.v), ["requested a path robots.txt asks visitors to stay out of"]);
  });

  it("a visitor gets a few decoys an hour, then the plain answers again, from the shared cache", async () => {
    const greedy: Who = { ip: "203.0.113.30", ua: SCANNER };
    await probe(greedy);
    const got = [];
    for (let i = 0; i < 5; i++) got.push((await send("GET", `/api/admin/config?n=${i}`, greedy)).status);
    assert.deepEqual(got, [200, 200, 200, 200, 200]);
    const sixth = await send("GET", "/api/admin/config", greedy);
    assert.deepEqual([sixth.status, sixth.headers.get("x-ia-path")], [404, "cache"]);
  });

  it("an expired canary is just a string", async () => {
    const t = db.prepare("SELECT token FROM canaries WHERE name = 'db_password' LIMIT 1").get() as { token: string };
    db.prepare("UPDATE canaries SET expires_at = ? WHERE token = ?").run(Date.now() - 1, t.token);
    gw.refresh();
    const r = await send("POST", "/api/login", { ip: "198.51.100.34", body: { username: "admin", password: t.token } });
    assert.equal(r.status, 401);
  });

  it("/_ia/info/decoys tells anyone what happened, never who", async () => {
    const r = await send("GET", "/_ia/info/decoys", { ip: "198.51.100.35" });
    assert.equal(r.status, 200);
    const d = r.json;
    assert.equal(d.enabled, true);
    assert.equal(d.served_24h, decoysServed());
    assert.equal(d.served_24h, 10);
    assert.equal(d.sent_back_24h, 3);
    assert.deepEqual(d.trips.map((t: { where: string }) => t.where), ["header", "query string", "authorization header"]);
    const tokens = (db.prepare("SELECT token FROM canaries").all() as { token: string }[]).map((x) => x.token);
    assert.ok(!tokens.some((t) => r.text.includes(t)), "no canary value");
    assert.ok(!/203\.0\.113|198\.51\.100/.test(r.text), "no address");
  });

  it("the run list shows decoys to the owner only", async () => {
    const pub = await send("GET", "/_ia/info/feed?kind=http", { ip: "198.51.100.35" });
    assert.ok(!pub.text.includes('"decoy"'));
    const own = await send("GET", "/_ia/info/feed?kind=http");
    assert.equal(own.json.admin, true);
    assert.equal(own.json.items.filter((i: { decoy?: boolean }) => i.decoy).length, decoysServed());
  });
});
