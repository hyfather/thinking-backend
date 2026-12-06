// Alert levels end to end, on a throwaway instance (gateway + worker in this process, the
// mock engine in place of the model): scanner probes raise the site's level, the next
// agent runs get that level's model, the visitor who probed gets one level more, the ops
// agent is called straight away, and an operator's hold overrides it all.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query, so sign-ups fail.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "alert-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: path.resolve(import.meta.dirname, "../site"),
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "300",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config, levelSettings } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine } = await import("../src/engine/mock.ts");
const { writeHold } = await import("../src/threat.ts");

const base = `http://127.0.0.1:${port}`;
const send = async (method: string, p: string, o: { ip: string; ua?: string; body?: unknown }) => {
  const res = await fetch(base + p, {
    method,
    headers: { "x-real-ip": o.ip, "user-agent": o.ua ?? "Mozilla/5.0 (test)", "content-type": "application/json", prefer: "wait=30" },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};

describe("alert levels on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  const engine = new MockEngine();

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

  const levelOf = (username: string) =>
    (db.prepare("SELECT level FROM jobs WHERE route = 'POST /api/register' AND json_extract(request, '$.body') LIKE ? ORDER BY created_at DESC LIMIT 1").get(`%${username}%`) as { level: string } | undefined)?.level;

  it("starts calm, and an ordinary sign-up runs on the calm model", async () => {
    const r = await send("POST", "/api/register", { ip: "198.51.100.10", body: { username: "calm_carol", password: "longenough1" } });
    assert.equal(r.status, 201);
    assert.equal(levelOf("calm_carol"), "calm");
    assert.equal(engine.lastProfile?.model, levelSettings(worker["app"], null, "calm").model);
    const a = await send("GET", "/_ia/info/alert", { ip: "198.51.100.10" });
    assert.equal(a.json.level, "calm");
    assert.equal(a.json.enabled, true);
  });

  it("scanner probes raise the site's level", async () => {
    const paths = ["/.env", "/wp-login.php", "/.git/config", "/phpmyadmin/", "/xmlrpc.php", "/server-status", "/actuator/env", "/.aws/credentials", "/a.php", "/b.php", "/c.php", "/d.php", "/e.asp", "/f.jsp", "/g.cgi", "/cgi-bin/x", "/wp-admin/", "/h.php", "/i.php", "/j.php", "/k.php", "/l.php"];
    for (const p of paths) await send("GET", p, { ip: "203.0.113.9", ua: "Nuclei" });
    gw.alerts.assess();
    const a = await send("GET", "/_ia/info/alert", { ip: "198.51.100.10" });
    assert.equal(a.json.level, "elevated");
    assert.deepEqual(a.json.why, [`${paths.length} scanner probes`]);
    assert.equal(a.json.changes[0].to, "elevated");
  });

  it("an ordinary visitor now gets the elevated model; the prober gets the attack model", async () => {
    const r1 = await send("POST", "/api/register", { ip: "198.51.100.11", body: { username: "plain_pat", password: "longenough1" } });
    assert.equal(r1.status, 201);
    assert.equal(levelOf("plain_pat"), "elevated");
    assert.equal(engine.lastProfile?.model, levelSettings(worker["app"], null, "elevated").model);

    const r2 = await send("POST", "/api/register", { ip: "203.0.113.9", ua: "Nuclei", body: { username: "nosy_ned", password: "longenough1" } });
    assert.equal(r2.status, 201);
    assert.equal(levelOf("nosy_ned"), "attack");
    assert.equal(engine.lastProfile?.model, levelSettings(worker["app"], null, "attack").model);
    const ctx = (db.prepare("SELECT json_extract(request, '$.access.alert') AS a FROM jobs WHERE json_extract(request, '$.body') LIKE '%nosy_ned%'").get() as { a: string }).a;
    const alert = JSON.parse(ctx);
    assert.equal(alert.site, "elevated");
    assert.equal(alert.this_request, "attack");
    assert.ok(alert.visitor.includes("requested scanner paths"));
  });

  it("the ops agent is called straight away when the level goes up", async () => {
    // The worker reads the published level at most once a second; its 5-second timer may
    // also get there first. Either way an ops check is queued within a couple of seconds.
    const find = () => db.prepare("SELECT level, json_extract(request, '$.trigger') AS trigger FROM jobs WHERE kind = 'ops' ORDER BY created_at DESC LIMIT 1").get() as { level: string; trigger: string } | undefined;
    for (let i = 0; i < 40 && !find(); i++) {
      worker.opsTick();
      await new Promise((r) => setTimeout(r, 100));
    }
    const ops = find();
    assert.ok(ops, "an ops check was queued");
    assert.equal(ops.trigger, "level_rose");
    assert.equal(ops.level, "elevated");
  });

  it("the run list shows each run's level", async () => {
    const f = await send("GET", "/_ia/info/feed?kind=http&limit=50", { ip: "198.51.100.10" });
    const levels = new Set(f.json.items.map((it: { level: string }) => it.level));
    for (const l of ["calm", "elevated", "attack"]) assert.ok(levels.has(l), `a run at ${l}`);
  });

  it("an operator's hold overrides the signals", async () => {
    writeHold(db, "pin", { level: "calm", until: Date.now() + 60_000, by: "operator", reason: "load test" });
    gw.alerts.assess();
    const a = await send("GET", "/_ia/info/alert", { ip: "198.51.100.10" });
    assert.deepEqual([a.json.level, a.json.source], ["calm", "operator"]);
    assert.deepEqual(a.json.why, ["held by the site's operator"]);
    assert.ok(!JSON.stringify(a.json).includes("load test"), "a hold's reason is not public");
    const r = await send("POST", "/api/register", { ip: "198.51.100.12", body: { username: "held_hal", password: "longenough1" } });
    assert.equal(r.status, 201);
    assert.equal(levelOf("held_hal"), "calm");
    writeHold(db, "pin", null);
  });
});
