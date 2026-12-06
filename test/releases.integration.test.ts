// Releases end to end, on a throwaway instance (gateway + worker in this process, the mock engine
// in place of the model) whose site directory is a copy this test can redeploy: a deploy is
// recorded and both halves switch to it (and stop serving answers cached under the old one); a
// release that breaks answers for many visitors is rolled back by the ops agent, both halves
// switch back within seconds and the owner is told; one address crashing a new release can't get
// the one before it back, even from an ops agent that would roll back at any sign of trouble; a
// restart keeps a rollback; the owner rolls forward; /info shows it all, and never who.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "releases-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
const REPO_SITE = path.resolve(import.meta.dirname, "../site");
// The site this instance runs: its own copy of the four release files, the rest shared.
const SITE = path.join(dir, "site");
mkdirSync(SITE);
for (const f of ["APP.md", "app.json", "models.json", "bff.js"]) copyFileSync(path.join(REPO_SITE, f), path.join(SITE, f));
for (const d of ["public", "quiz", "migrations"]) symlinkSync(path.join(REPO_SITE, d), path.join(SITE, d));
const APP_MD = readFileSync(path.join(REPO_SITE, "APP.md"), "utf8");
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: path.join(dir, "data"), IA_SITE_DIR: SITE,
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0", IA_RELEASE_LABEL: "it",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");
const { liveRelease, rollBack, rollForward } = await import("../src/releases.ts");

// The quiz as the mock plays it, except: a release whose instructions say BREAK-EVERYTHING
// answers every request with a 500 (a bad change of instructions); one that says CRASH-ON-INPUT
// crashes on any request from a "crash-me" user agent (a bug only the attacker's requests reach);
// GET /api/cached is a public answer saying which instructions wrote it. The ops agent is the
// mock's, or, when `triggerHappy`, one that rolls back at any sign of trouble.
let triggerHappy = false;
let opsSummary = "";
let slowGate: Promise<void> | null = null; // the next GET /api/cached waits for this
const engine = new MockEngine(async (p) => {
  if (p.profile.kind === "ops") {
    if (triggerHappy) {
      const r = await p.call("rollback_release", { reason: "there was some trouble, and any trouble is reason enough" });
      opsSummary = r.error ?? `rolled back to ${r.to}`;
      return { healthy: false, summary: opsSummary, actions: [] };
    }
    const out = (await quiz(p)) as { summary: string };
    opsSummary = out.summary;
    return out;
  }
  if (p.profile.systemPrompt.includes("BREAK-EVERYTHING")) return { status: 500, content_type: "application/json", body: JSON.stringify({ error: "broken" }), cache: "none" };
  const req = parseRequest(p.message);
  if (p.profile.systemPrompt.includes("CRASH-ON-INPUT") && /crash-me/.test(req.headers["user-agent"] ?? "")) throw new Error("crashed on the attacker's input");
  if (req.path === "/api/cached") {
    const by = p.profile.systemPrompt.match(/RELEASE-NOTE: (\w+)/)?.[1] ?? "the first";
    if (slowGate) {
      const g = slowGate;
      slowGate = null;
      await g;
    }
    return { status: 200, content_type: "application/json", body: JSON.stringify({ written_by: by }), cache: "public", cache_ttl_s: 300 };
  }
  return quiz(p);
});

const base = `http://127.0.0.1:${port}`;
const send = async (method: string, p: string, ip: string, o: { body?: unknown; headers?: Record<string, string> } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { "x-real-ip": ip, "user-agent": `Mozilla/5.0 (releases test ${ip})`, "content-type": "application/json", prefer: "wait=30", ...(o.headers ?? {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
};
const until = async (what: string, f: () => boolean, ms = 4000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe("releases on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let store: Awaited<ReturnType<typeof AppStore.open>>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  const releases: string[] = []; // in the order deployed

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

  // Change APP.md and reload both halves, as `systemctl reload` would after a deploy.
  const deploy = async (extra: string) => {
    writeFileSync(path.join(SITE, "APP.md"), `${APP_MD}\n${extra}\n`);
    await gw.reload();
    await worker.reload();
    const live = liveRelease(db)!;
    releases.push(live.release);
    return live.release;
  };
  const both = (id: string) => until(`both halves on ${id}`, () => gw.serving() === id && worker.serving === id);
  const releaseOfJob = (id: string | null) => (db.prepare("SELECT release FROM jobs WHERE id = ?").get(id) as { release: string | null } | undefined)?.release;
  const opsCheck = async () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'ops' AND state IN ('done','failed')").get() as { n: number }).n;
    assert.equal(worker.scheduleOps(), true);
    await until("the ops check", () => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'ops' AND state IN ('done','failed')").get() as { n: number }).n > before);
  };
  // Agent runs from n visitors at different addresses (paths nobody has: the agent answers 404).
  const traffic = async (n: number, tag: string, headers: Record<string, string> = {}, ip = (i: number) => `198.51.100.${(releases.length * 20 + i) % 250 + 1}`) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await send("GET", `/api/${tag}-${i}`, ip(i), { headers }));
    return out;
  };

  it("records the release it started on, and tags every run with it", async () => {
    const live = liveRelease(db)!;
    assert.deepEqual([live.how, live.by, live.prev], ["deploy", "disk", null]);
    releases.push(live.release);
    assert.equal(gw.serving(), live.release);
    assert.equal(worker.serving, live.release);
    const r = await send("GET", "/api/cached", "198.51.100.1");
    assert.deepEqual([r.status, r.json, r.headers.get("x-ia-path")], [200, { written_by: "the first" }, "agent"]);
    assert.equal(releaseOfJob(r.headers.get("x-ia-job")), live.release);
    assert.equal((await send("GET", "/api/cached", "198.51.100.2")).headers.get("x-ia-path"), "cache", "a public answer is cached");
  });

  it("a deploy is a new release: both halves switch, and answers cached under the old one are dropped", async () => {
    const v2 = await deploy("RELEASE-NOTE: second (a harmless change)");
    assert.notEqual(v2, releases[0]);
    await both(v2);
    const r = await send("GET", "/api/cached", "198.51.100.3");
    assert.deepEqual([r.json, r.headers.get("x-ia-path")], [{ written_by: "second" }, "agent"], "not the old release's cached answer");
    assert.equal(releaseOfJob(r.headers.get("x-ia-job")), v2);
    // a reload with nothing changed is not a deploy
    await gw.reload();
    await worker.reload();
    assert.equal(liveRelease(db)!.release, v2);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM release_log").get() as { n: number }).n, 2);
  });

  it("an answer still running when the site rolls back goes to whoever asked, and is never cached for the next visitor", async () => {
    const [v1, v2] = releases;
    let open!: () => void;
    slowGate = new Promise<void>((r) => (open = r));
    const slow = send("GET", "/api/cached?caught=1", "198.51.100.30");
    await until("the slow run to start", () => !!db.prepare("SELECT 1 FROM jobs WHERE state = 'running' AND json_extract(request, '$.path') = '/api/cached'").get());
    assert.equal(rollBack(db, { by: "operator", reason: "testing a run caught mid-way" }).ok, true);
    await both(v1);
    open();
    const r = await slow;
    assert.deepEqual(r.json, { written_by: "second" }, "the run finishes on the release it started on");
    const next = await send("GET", "/api/cached?caught=1", "198.51.100.31");
    assert.deepEqual([next.json, next.headers.get("x-ia-path")], [{ written_by: "the first" }, "agent"], "not v2's answer from the cache");
    assert.equal(rollForward(db, { by: "operator", reason: "back to the release on disk" }).ok, true);
    await both(v2);
  });

  it("a release that breaks answers for many visitors is rolled back by the ops agent, and the owner is told", async () => {
    const v2 = releases[1];
    for (const r of await traffic(6, "fine")) assert.equal(r.status, 404); // v2's baseline
    const v3 = await deploy("BREAK-EVERYTHING");
    await both(v3);
    const broken = await traffic(5, "broken");
    assert.deepEqual(broken.map((r) => r.status), [500, 500, 500, 500, 500]);
    await opsCheck();
    assert.match(opsSummary, /Rolled back release/);
    const live = liveRelease(db)!;
    assert.deepEqual([live.release, live.how, live.prev], [v2, "rollback", v3]);
    assert.match(live.by, /^ops:/);
    await both(v2);
    const after = await send("GET", "/api/after-the-rollback", "198.51.100.99");
    assert.equal(after.status, 404, "answering again");
    assert.equal(releaseOfJob(after.headers.get("x-ia-job")), v2);
    const esc = db.prepare("SELECT severity, subject FROM escalations ORDER BY id DESC LIMIT 1").get() as { severity: string; subject: string };
    assert.deepEqual([esc.severity, esc.subject], ["high", `Rolled back: release ${v3} -> ${v2}`]);
    // the next check: already a rollback, nothing more to do
    await opsCheck();
    assert.equal(liveRelease(db)!.release, v2);
  });

  it("a restart keeps the rollback, and drops answers cached under another release", async () => {
    const v2 = releases[1];
    // the caches say they hold another release's answers (as after a rollback during a restart)
    db.prepare("INSERT INTO cache (key, response, expires_at, deps) VALUES ('stale', '{}', ?, '{}')").run(Date.now() + 3600_000);
    db.prepare("UPDATE meta SET value = 'aaaaaaaaaaaa' WHERE name = 'cache_release'").run();
    const store2 = await AppStore.open(config.dataDir, config.siteDir, db);
    const w2 = new Worker(db, store2, config, engine);
    const g2 = createGateway({ db, store: store2, cfg: config });
    try {
      assert.equal(db.prepare("SELECT 1 FROM cache WHERE key = 'stale'").get(), undefined, "dropped at start");
      assert.equal((db.prepare("SELECT value FROM meta WHERE name = 'cache_release'").get() as { value: string }).value, v2);
      assert.equal(w2.serving, v2);
      assert.equal(g2.serving(), v2);
      assert.equal(w2["instructions"], `${APP_MD}\nRELEASE-NOTE: second (a harmless change)\n`, "v2's instructions, from its stored copy");
    } finally {
      await g2.close();
      store2.close();
    }
  });

  it("the owner rolls forward; then the ops agent can't take that release down", async () => {
    const v3 = releases[2];
    assert.equal(rollForward(db, { by: "operator", reason: "testing the broken one again" }).ok, true);
    await both(v3);
    await traffic(5, "still-broken");
    await opsCheck();
    assert.equal(liveRelease(db)!.release, v3, "the ops agent left it");
    // the owner deploys a fix
    const v4 = await deploy("CRASH-ON-INPUT (a fix, with a bug only one visitor's requests reach)");
    await both(v4);
    for (const r of await traffic(6, "fixed")) assert.equal(r.status, 404);
  });

  it("one address crashing a new release can't get the one before it back, even from a trigger-happy ops agent", async () => {
    const v4 = releases[3];
    const attacker = "203.0.113.66";
    const hits = await traffic(12, "crash", { "user-agent": "crash-me/1.0" }, () => attacker);
    assert.ok(hits.every((r) => r.status === 502), hits.map((r) => r.status).join(","));
    triggerHappy = true;
    try {
      await opsCheck();
    } finally {
      triggerHappy = false;
    }
    assert.match(opsSummary, /can't roll back: set aside the 2 addresses with the most trouble, and no other address had a failed run or a 5xx answer/);
    assert.equal(liveRelease(db)!.release, v4);
    assert.equal(gw.serving(), v4);
  });

  it("/info shows the live release, how each did, and every change with its reason; never who", async () => {
    const r = await send("GET", "/_ia/info/releases", "198.51.100.200");
    assert.equal(r.status, 200);
    const d = r.json;
    assert.equal(d.live.id, releases[3]);
    assert.deepEqual(d.changes.map((c: { how: string }) => c.how), ["deploy", "rollforward", "rollback", "deploy", "rollforward", "rollback", "deploy", "deploy"]);
    const rb = d.changes.find((c: { how: string; by: string }) => c.how === "rollback" && c.by === "the ops agent");
    assert.equal(rb.by, "the ops agent");
    assert.match(rb.reason, /in trouble across 5 addresses/);
    const broken = d.releases.find((x: { id: string }) => x.id === releases[2]);
    assert.ok(broken.trouble_pct >= 50, JSON.stringify(broken));
    for (const who of ["203.0.113", "198.51.100", "ops:"]) assert.ok(!r.text.includes(who), `no ${who}`);
    // the overview's ops log carries the changes too
    const o = await send("GET", "/_ia/info/overview", "198.51.100.200");
    const ev = o.json.events.find((e: { kind: string }) => e.kind === "release.rollback");
    assert.equal(ev.data.by, "the ops agent");
  });
});
