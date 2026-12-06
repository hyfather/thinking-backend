// Trap streets on a GET route that is shared and cacheable (an article, a product page: what a
// scraper reads), on a throwaway instance with a copy of site/ given one: an ordinary visitor's
// answer is cached and shared as usual, but a copier never reads the shared cache (the truth there
// would give its trap streets away), never joins anyone else's job, and nothing it was answered,
// made up or not, goes into the cache or to the edge for anyone else.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const SALT = "trap-streets-get-salt";
const REPO = path.resolve(import.meta.dirname, "..");
const dir = mkdtempSync(path.join(tmpdir(), "traps-get-"));
const site = path.join(dir, "site");
mkdirSync(site);
for (const f of ["APP.md", "models.json", "bff.js"]) copyFileSync(path.join(REPO, "site", f), path.join(site, f));
for (const d of ["public", "quiz", "migrations"]) symlinkSync(path.join(REPO, "site", d), path.join(site, d));
// the quiz's routes, and one more: a shared GET a scraper would walk, with trap streets on every item
const appJson = JSON.parse(readFileSync(path.join(REPO, "site", "app.json"), "utf8"));
appJson.routes.unshift({ match: "GET /api/fact", priority: 3, shared: true, traps: { item: "query.n", one_in: 2 } });
writeFileSync(path.join(site, "app.json"), JSON.stringify(appJson));
const port = 21000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: path.join(dir, "data"), IA_SITE_DIR: site,
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: SALT, IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");
const { markCopier, pickTrap } = await import("../src/traps.ts");

// GET /api/fact?n=<n>: the truth, the same for everyone and cacheable; a trap street where the
// platform says so.
const runs: string[] = [];
const engine = new MockEngine(async (p) => {
  if (p.profile.kind !== "http") return quiz(p);
  const req = parseRequest(p.message);
  if (req.path !== "/api/fact") return quiz(p);
  runs.push(req.headers["user-agent"] ?? "");
  const n = req.query.n;
  const ctx = JSON.parse(p.message.slice(p.message.indexOf("<access_context"), p.message.indexOf("</access_context>")).replace(/^[^\n]*\n/, ""));
  if (ctx.copying?.trap_street) {
    const made = `Fact ${n} is that the first website went live in a garage in Palo Alto in 1987.`;
    return { status: 200, content_type: "application/json", body: JSON.stringify({ n, fact: made }), cache: "public", cache_ttl_s: 300, trap: [made] };
  }
  return { status: 200, content_type: "application/json", body: JSON.stringify({ n, fact: `the true fact number ${n}` }), cache: "public", cache_ttl_s: 300 };
});

const base = `http://127.0.0.1:${port}`;
const get = async (p: string, who: { ip: string; ua: string }) => {
  const res = await fetch(base + p, { headers: { "user-agent": who.ua, "x-real-ip": who.ip, prefer: "wait=30" } });
  return { status: res.status, path: res.headers.get("x-ia-path"), cc: res.headers.get("cache-control"), json: (await res.json()) as { fact: string } };
};

describe("trap streets on a shared, cacheable GET route", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  before(async () => {
    db = openDb(config.dataDir);
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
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

  const reader = { ip: "198.51.100.61", ua: "Mozilla/5.0 reader" };
  const copier = { ip: "203.0.113.61", ua: "python-requests/2.32.3" };
  const copierClient = () => (db.prepare("SELECT client FROM activity WHERE ua = ? LIMIT 1").get(copier.ua) as { client: string } | undefined)?.client;

  it("an ordinary visitor's answer is cached and shared, but never kept by the edge", async () => {
    const first = await get("/api/fact?n=1", reader);
    assert.deepEqual([first.status, first.path, first.json.fact], [200, "agent", "the true fact number 1"]);
    const again = await get("/api/fact?n=1", { ...reader, ip: "198.51.100.62" });
    assert.deepEqual([again.path, again.json.fact], ["cache", "the true fact number 1"]);
    assert.doesNotMatch(String(again.cc), /public/); // one URL can be the truth for one visitor and made up for the next
  });

  it("a copier never reads that cache, and what it is told never goes into it", async () => {
    await get("/api/fact?n=99", copier); // seen once, so the platform knows its browser
    const client = copierClient()!;
    assert.ok(client);
    markCopier(db, { client, user_id: null, addr: "", job_id: "j", route: "GET /api/fact", why: "a scraper walking every fact" });
    const range = (a: number) => Array.from({ length: 20 }, (_, i) => a + i); // facts nobody has asked for yet
    const n = range(10).find((i) => pickTrap(SALT, `c:${client}`, String(i), 2))!;
    assert.ok(n, "one of twenty facts is a trap street for this copier");
    // cached for everyone else already: the copier still gets a run of its own
    await get(`/api/fact?n=${n}`, reader);
    const before = runs.length;
    const r = await get(`/api/fact?n=${n}`, copier);
    assert.deepEqual([r.status, r.path], [200, "agent"]);
    assert.match(r.json.fact, /garage in Palo Alto/);
    assert.equal(runs.length, before + 1);
    // and nobody else is ever handed what it was told
    const after = await get(`/api/fact?n=${n}`, { ...reader, ip: "198.51.100.63" });
    assert.equal(after.json.fact, `the true fact number ${n}`);
    // a fact that isn't a trap street for it: the truth, still not from the shared cache, and not put there
    const m = range(40).find((i) => !pickTrap(SALT, `c:${client}`, String(i), 2))!;
    const plain = await get(`/api/fact?n=${m}`, copier);
    assert.deepEqual([plain.path, plain.json.fact], ["agent", `the true fact number ${m}`]);
    assert.equal((await get(`/api/fact?n=${m}`, { ...reader, ip: "198.51.100.64" })).path, "agent");
  });
});
