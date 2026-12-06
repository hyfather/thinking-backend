// A pending request's progress on a running instance (gateway + worker in this process, the mock
// engine in place of the model): the 202 says what the model is doing, a poll that sends back what
// it saw (?seen=) is answered as soon as that changes, and someone else polling the same job gets
// the stage without the steps.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "progress-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: path.resolve(import.meta.dirname, "../site"),
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "2", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz } = await import("../src/engine/mock.ts");

// The register run stops after its first look-up until the test lets it go on.
let release: () => void = () => {};
const engine = new MockEngine(async (p) => {
  if (p.profile.kind === "http" && p.message.includes("/api/register")) {
    await p.call("db_get", { table: "users", id: "nobody_here" });
    await new Promise<void>((r) => (release = r));
  }
  return quiz(p);
});

const base = `http://127.0.0.1:${port}`;
const UA = "Mozilla/5.0 progress test";
const get = async (url: string, ua = UA) => {
  const res = await fetch(base + url, { headers: { "user-agent": ua, "x-real-ip": "198.51.100.7" } });
  return { status: res.status, json: (await res.json()) as any };
};

describe("progress on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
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
    release();
    await gw.close();
    await worker.stop(2_000);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("says what the model is doing, and wakes a poll when that changes", async () => {
    const res = await fetch(base + "/api/register", {
      method: "POST",
      headers: { "user-agent": UA, "x-real-ip": "198.51.100.7", "content-type": "application/json", prefer: "wait=1" },
      body: JSON.stringify({ username: "prog_tester", password: "correct horse battery" }),
    });
    assert.equal(res.status, 202);
    const first = (await res.json()) as any;
    assert.equal(first.status, "pending");
    assert.match(first.poll, /^\/_ia\/jobs\/[a-f0-9]{32}$/);
    assert.equal(first.progress.stage, "working", JSON.stringify(first.progress));
    assert.match(first.progress.title, /\(mock\) looked up a users row$/);
    assert.deepEqual(first.progress.steps.map((s: any) => s.stage), ["start", "tool"]);
    assert.ok(first.progress.v);

    // Nothing new: the poll waits out its time and says the same.
    const t0 = Date.now();
    const same = await get(`${first.poll}?wait=1&seen=${first.progress.v}`);
    assert.equal(same.status, 202);
    assert.ok(Date.now() - t0 >= 900, "held until its wait ran out");
    assert.equal(same.json.progress.v, first.progress.v);

    // Someone else holding the id gets the stage, not the steps.
    const other = await get(`${first.poll}?wait=0`, "Mozilla/5.0 someone else");
    assert.equal(other.status, 202);
    assert.deepEqual(other.json.progress.steps.map((s: any) => s.stage), ["start"]);
    assert.equal(other.json.progress.turn, 0);

    // Let the run go on: a poll with an old v is answered once it has news, well before 10 s.
    const t1 = Date.now();
    setTimeout(() => release(), 300);
    const done = await get(`${first.poll}?wait=10&seen=${first.progress.v}`);
    assert.ok(Date.now() - t1 < 5_000);
    if (done.status === 202) {
      assert.notEqual(done.json.progress.v, first.progress.v);
      const end = await get(`${first.poll}?wait=10`);
      assert.equal(end.status, 201, JSON.stringify(end.json));
    } else assert.equal(done.status, 201, JSON.stringify(done.json));
  });

  it("once answered, the whole run stays readable: its spans and size for its own visitor, less for anyone else", async () => {
    release();
    const res = await fetch(base + "/api/register", {
      method: "POST",
      headers: { "user-agent": UA, "x-real-ip": "198.51.100.7", "content-type": "application/json", prefer: "wait=1" },
      body: JSON.stringify({ username: "prog_tester3", password: "correct horse battery" }),
    });
    const job = res.headers.get("x-ia-job");
    assert.match(job ?? "", /^[a-f0-9]{32}$/);
    if (res.status === 202) {
      setTimeout(() => release(), 100);
      const end = await get(`/_ia/jobs/${job}?wait=10`);
      assert.equal(end.status, 201, JSON.stringify(end.json));
    }
    const mine = await get(`/_ia/jobs/${job}/run`);
    assert.equal(mine.status, 200);
    assert.equal(mine.json.stage, "done");
    assert.equal(mine.json.status, 201);
    assert.ok(mine.json.spans.some((s: any) => s.k === "calls" && s.calls.some((c: any) => c.text === "Looked up a users row")), JSON.stringify(mine.json.spans));
    assert.ok(!mine.json.spans.some((s: any) => s.open), "nothing is still going");
    assert.ok(mine.json.time.calls >= 1);
    assert.equal(typeof mine.json.turns, "number");
    assert.ok(!("response" in mine.json) && !JSON.stringify(mine.json).includes("prog_tester3"), "never the response or what was sent");
    const theirs = await get(`/_ia/jobs/${job}/run`, "Mozilla/5.0 someone else");
    assert.equal(theirs.status, 200);
    assert.ok(!theirs.json.spans.some((s: any) => s.k === "calls"));
    assert.equal(theirs.json.cost_usd, null);
    assert.equal(theirs.json.turns, null);
    assert.equal((await get(`/_ia/jobs/${"0".repeat(32)}/run`)).status, 404);
  });

  it("a stale v is answered at once", async () => {
    release();
    const res = await fetch(base + "/api/register", {
      method: "POST",
      headers: { "user-agent": UA, "x-real-ip": "198.51.100.7", "content-type": "application/json", prefer: "wait=1" },
      body: JSON.stringify({ username: "prog_tester2", password: "correct horse battery" }),
    });
    const first = (await res.json()) as any;
    assert.equal(res.status, 202);
    const t0 = Date.now();
    const r = await get(`${first.poll}?wait=10&seen=000000000000`);
    assert.ok(Date.now() - t0 < 1_000);
    assert.equal(r.status, 202);
    release();
  });
});
