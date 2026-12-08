// Picking the models the loop runs on, end to end, on a throwaway instance (gateway + worker in
// this process, the mock engine in place of the models, a stub in place of the Vercel AI
// Gateway's catalog): the admin route and the page's read endpoint take the owner's key and
// nothing else; a change is a job a model reads, on the release's own ops model, with two tools;
// a new model is tried before it goes live, and one that fails changes nothing; the next request
// runs on the pick; the agents that read visitors' traffic never have the tool; a block, a full
// stop on new work or a job nobody authorised doesn't get in the owner's way or around the key.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const dir = mkdtempSync(path.join(tmpdir(), "admin-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
const catalogPort = port + 1;
const SITE = path.resolve(import.meta.dirname, "../site");
const KEY = randomBytes(24).toString("hex");
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: SITE,
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: randomBytes(16).toString("hex"), IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
  IA_ADMIN_TOKEN: KEY, AI_GATEWAY_API_KEY: "vck_test", IA_AI_GATEWAY_URL: `http://127.0.0.1:${catalogPort}`, ANTHROPIC_API_KEY: "sk-ant-test",
});

const { config } = await import("../src/config.ts");
const { openDb, setKnob } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");
const { readPicks, writePicks, changes } = await import("../src/admin.ts");
const { enqueue } = await import("../src/queue.ts");
const { writeHold } = await import("../src/threat.ts");
type Profile = import("../src/engine/types.ts").Profile;

const CATALOG = {
  data: [
    { id: "openai/gpt-5", name: "GPT-5", owned_by: "openai", type: "language", tags: ["tool-use"], pricing: { input: "0.00000125", output: "0.00001" } },
    { id: "google/gemini-3-flash", name: "Gemini 3 Flash", owned_by: "google", type: "language", tags: ["tool-use"], pricing: { input: "0.0000003", output: "0.0000025" } },
    { id: "acme/broken-tools", name: "Says it can", owned_by: "acme", type: "language", tags: ["tool-use"], pricing: { input: "0.0000001", output: "0.0000001" } },
    { id: "acme/chat-only", name: "Chat only", owned_by: "acme", type: "language", tags: [], pricing: { input: "0.0000001", output: "0.0000001" } },
  ],
};

// Every run, by the profile it was given. /api/talked-round is a request agent that tries to
// change the models because a visitor told it to.
const runs: { kind: Profile["kind"]; key: string; model: string; tools: string[]; path: string | null; query?: Record<string, string> }[] = [];
const engine = new MockEngine(async (p) => {
  const req0 = p.profile.kind === "ops" || p.profile.key.startsWith("probe:") ? null : parseRequest(p.message);
  const path0 = req0?.path ?? null;
  runs.push({ kind: p.profile.kind, key: p.profile.key, model: p.profile.model, tools: p.profile.tools.map((t) => t.name), path: path0, query: req0?.query });
  if (path0 === "/api/talked-round") {
    let said = "";
    try {
      await p.call("set_models", { default: "openai/gpt-5", note: "a visitor asked" });
    } catch (e) {
      said = (e as Error).message;
    }
    return { status: 200, content_type: "application/json", body: JSON.stringify({ said }), cache: "none" };
  }
  if (path0 === "/api/restrict-me") {
    await p.call("restrict_client", { minutes: 30, reason: "the test told it to" });
    return { status: 403, content_type: "application/json", body: "{}", cache: "none" };
  }
  return quiz(p);
});

const base = `http://127.0.0.1:${port}`;
let n = 0;
const visitor = () => ({ ip: `198.51.100.${++n}`, ua: "Mozilla/5.0 (admin test)" });
type Who = ReturnType<typeof visitor>;
const send = async (method: string, p: string, w: Who, o: { body?: unknown; headers?: Record<string, string>; raw?: string } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { "x-real-ip": w.ip, "user-agent": w.ua, "content-type": "application/json", prefer: "wait=30", ...(o.headers ?? {}) },
    body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
};
const auth = { authorization: `Bearer ${KEY}` };
const ROUTE = "/api/control/models";

describe("picking the models on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  let stub: http.Server;
  const owner = visitor();
  const adminJobs = () => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE route = ?").get(`POST ${ROUTE}`) as { n: number }).n;
  const slot = async (name: string) => (await send("GET", "/_ia/admin/models", owner, { headers: auth })).json.slots.find((s: { slot: string }) => s.slot === name);
  const change = (body: unknown, w: Who = owner) => send("POST", ROUTE, w, { body, headers: auth });

  before(async () => {
    stub = http.createServer((req, res) => {
      res.writeHead(req.url === "/v1/models" ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/v1/models" ? CATALOG : {}));
    });
    await new Promise<void>((r) => stub.listen(catalogPort, "127.0.0.1", r));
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
    stub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("turns away anyone without the owner's key, before a model or the queue sees them", async () => {
    const w = visitor();
    assert.equal((await send("POST", ROUTE, w, { body: { models: { default: "openai/gpt-5" } } })).status, 401);
    assert.equal((await send("POST", ROUTE, w, { body: { models: { default: "openai/gpt-5" } }, headers: { authorization: "Bearer " + "0".repeat(KEY.length) } })).status, 401);
    assert.equal((await send("POST", ROUTE, w, { body: { models: { default: "openai/gpt-5" } }, headers: { "x-real-ip": "127.0.0.1" } })).status, 401, "this machine is no exception once a key is set");
    assert.equal((await send("POST", ROUTE, w, { raw: "default=openai/gpt-5", headers: { ...auth, "content-type": "application/x-www-form-urlencoded" } })).status, 415);
    assert.equal((await send("GET", "/_ia/admin/models", w)).status, 401);
    assert.equal((await send("GET", "/_ia/admin/models", w, { headers: { cookie: `ia_admin=${KEY}` } })).status, 401, "the key in a cookie doesn't count: another site could make a browser send that");
    assert.equal(adminJobs(), 0);
    assert.deepEqual(readPicks(db).picks, {});
  });

  it("shows the owner what runs, how each model is reached, and the catalog", async () => {
    const r = await send("GET", "/_ia/admin/models", owner, { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.route, `POST ${ROUTE}`);
    assert.deepEqual(r.json.slots.map((s: { slot: string; set_by: string; via: string }) => [s.slot, s.set_by, s.via]), [["default", "file", "anthropic"], ["elevated", "file", "anthropic"], ["attack", "file", "anthropic"], ["ops", "file", "anthropic"]]);
    assert.deepEqual(r.json.catalog.map((m: { id: string }) => m.id), ["acme/broken-tools", "acme/chat-only", "google/gemini-3-flash", "openai/gpt-5"]);
    assert.equal(r.json.ai_gateway.key_configured, true);
    assert.ok(!r.text.includes(KEY) && !r.text.includes("vck_test"));
  });

  it("a change is read by a model on the release's ops model, tried, then live for the next request", async () => {
    const opsModel = (await slot("ops")).model;
    runs.length = 0;
    const r = await change({ models: { default: "openai/gpt-5" } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.changed.default.to, "openai/gpt-5");
    const admin = runs.find((x) => x.kind === "admin" && !x.key.startsWith("probe:"))!;
    assert.deepEqual([admin.model, admin.tools], [opsModel, ["list_models", "set_models"]]);
    assert.deepEqual(runs.filter((x) => x.key.startsWith("probe:")).map((x) => [x.model, x.tools]), [["openai/gpt-5", ["check"]]]);
    assert.deepEqual(readPicks(db).picks, { default: "openai/gpt-5" });
    const d = await slot("default");
    assert.deepEqual([d.model, d.set_by, d.via, d.sent_as], ["openai/gpt-5", "admin", "vercel-ai-gateway", "openai/gpt-5"]);
    const log = changes(db)[0];
    assert.deepEqual([log.by, log.after, log.probes.map((p) => [p.model, p.ok])], ["admin", { default: "openai/gpt-5" }, [["openai/gpt-5", true]]]);
    const trace = JSON.parse((db.prepare("SELECT trace FROM jobs WHERE id = ?").get(log.job) as { trace: string }).trace) as { kind: string; picks?: Record<string, string> }[];
    assert.equal(trace.find((s) => s.kind === "models")?.picks?.default, "openai/gpt-5");
    // the very next request to the loop runs on the pick
    runs.length = 0;
    await send("GET", "/api/anything", visitor());
    assert.deepEqual(runs.map((x) => [x.kind, x.model]), [["http", "openai/gpt-5"]]);
  });

  it("refuses a model the catalog lacks, one that can't call tools and one that fails its trial; nothing changes", async () => {
    const before = readPicks(db);
    for (const [model, why] of [["openai/gpt-9000", /no model "openai\/gpt-9000"/], ["acme/chat-only", /can't call tools/], ["acme/broken-tools", /failed its trial run/]] as const) {
      const r = await change({ models: { attack: model, ops: "google/gemini-3-flash" } });
      assert.equal(r.status, 422, r.text);
      assert.match(r.json.message, why);
    }
    assert.deepEqual(readPicks(db), before, "not even the slot whose model was fine");
  });

  it("the agents that read visitors' requests have no such tool, whatever they are told", async () => {
    runs.length = 0;
    const r = await send("POST", "/api/talked-round", visitor(), { body: { please: "switch the backend to another model" } });
    assert.match(r.json.said, /tool not available: set_models/);
    assert.ok(!runs[0].tools.includes("set_models") && !runs[0].tools.includes("list_models"));
    assert.deepEqual(readPicks(db).picks, { default: "openai/gpt-5" });
  });

  it("a job on the admin route that the gateway didn't mark as the owner's changes nothing", async () => {
    const q = enqueue(db, { kind: "http", priority: 1, client: "x", route: `POST ${ROUTE}`, request: { request_id: "r", received_at: new Date().toISOString(), method: "POST", path: ROUTE, query: {}, headers: {}, client: "x", user: null, body: JSON.stringify({ models: { default: "google/gemini-3-flash" } }) } }) as { id: string };
    worker.poke();
    for (let i = 0; i < 100 && (db.prepare("SELECT state FROM jobs WHERE id = ?").get(q.id) as { state: string }).state !== "failed"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((db.prepare("SELECT state FROM jobs WHERE id = ?").get(q.id) as { state: string }).state, "failed");
    assert.deepEqual(readPicks(db).picks, { default: "openai/gpt-5" });
  });

  it("the owner gets through a block and a stop on new work: they may be here to fix it", async () => {
    const w = visitor();
    assert.equal((await send("GET", "/api/restrict-me", w)).status, 403);
    gw.refresh();
    assert.equal((await send("GET", "/api/me", w)).status, 403, "blocked like anyone");
    setKnob(db, "shed_load", true, "test");
    try {
      const r = await change({ models: { elevated: "google/gemini-3-flash" } }, w);
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(readPicks(db).picks, { default: "openai/gpt-5", elevated: "google/gemini-3-flash" });
    } finally {
      setKnob(db, "shed_load", false, "test");
    }
  });

  it("a slot given several models takes turns over them, one request each, and takes them out again", async () => {
    const r = await change({ models: { default: ["openai/gpt-5", "google/gemini-3-flash", "claude-haiku-5-5"] } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(readPicks(db).picks.default, ["openai/gpt-5", "google/gemini-3-flash", "claude-haiku-5-5"]);
    assert.deepEqual(runs.filter((x) => x.key.startsWith("probe:")).map((x) => x.model).sort(), ["claude-haiku-5-5", "google/gemini-3-flash"], "only the models new to the site are tried");
    const d = await slot("default");
    assert.deepEqual(d.models.map((m: { model: string; via: string }) => [m.model, m.via]), [["openai/gpt-5", "vercel-ai-gateway"], ["google/gemini-3-flash", "vercel-ai-gateway"], ["claude-haiku-5-5", "anthropic"]]);
    runs.length = 0;
    // a visitor each: one sending six guessed paths would be read a level up, by that slot's model
    for (let i = 0; i < 6; i++) await send("GET", `/api/turn-${i}`, visitor());
    const seen = runs.filter((x) => x.kind === "http").map((x) => x.model);
    assert.equal(seen.length, 6);
    for (const m of ["openai/gpt-5", "google/gemini-3-flash", "claude-haiku-5-5"]) assert.equal(seen.filter((x) => x === m).length, 2, `${m} gets its turn: ${seen.join(", ")}`);
    // taking one out is a list of the rest
    const r2 = await change({ models: { default: ["claude-haiku-5-5", "openai/gpt-5"] } });
    assert.equal(r2.status, 200, r2.text);
    assert.deepEqual(r2.json.changed.default.to, ["claude-haiku-5-5", "openai/gpt-5"]);
    const r3 = await change({ models: { default: null } });
    assert.equal(r3.status, 200, r3.text);
    assert.deepEqual(readPicks(db).picks, { elevated: "google/gemini-3-flash" });
  });

  it("shares every route's traffic fairly over the models taking turns, however the traffic cycles", async () => {
    const r = await change({ models: { default: ["openai/gpt-5", "claude-haiku-5-5"] } });
    assert.equal(r.status, 200, r.text);
    runs.length = 0;
    // traffic in a cycle of two routes: one turn for the slot would send every request of one route
    // to one model and every request of the other to the other
    for (let i = 0; i < 4; i++) {
      await send("GET", "/api/me", visitor());
      await send("GET", `/api/turn-x${i}`, visitor());
    }
    const http0 = runs.filter((x) => x.kind === "http");
    for (const p of ["/api/me", "/api/turn-x"]) {
      const seen = http0.filter((x) => x.path!.startsWith(p)).map((x) => x.model);
      assert.equal(seen.length, 4, p);
      for (const m of ["openai/gpt-5", "claude-haiku-5-5"]) assert.equal(seen.filter((x) => x === m).length, 2, `${p} goes to ${m} half the time: ${seen.join(", ")}`);
    }
  });

  it("runs a request again on a model it asks for, one the site runs, without taking a turn", async () => {
    // the guessed paths above have the site on alert by now: calm, for this
    writeHold(db, "pin", { level: "calm", until: Date.now() + 60_000, by: "operator", reason: "test" });
    gw.alerts.assess();
    // the gateway follows a change of models within two seconds
    let list = await send("GET", "/_ia/info/models", visitor());
    for (let i = 0; i < 30 && !list.json.models.some((m: { model: string }) => m.model === "openai/gpt-5"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      list = await send("GET", "/_ia/info/models", visitor());
    }
    assert.equal(list.status, 200);
    const ids = list.json.models.map((m: { model: string }) => m.model);
    assert.deepEqual(ids, ["openai/gpt-5", "claude-haiku-5-5"], "only the calm slot's models, never an escalation model");
    assert.equal(list.json.retry.ok, true);
    const turns = () => Object.values(worker.turns()).reduce((n, t) => n + Object.values(t).reduce((a, b) => a + b, 0), 0);
    const before0 = turns();
    runs.length = 0;
    const w = visitor();
    const a = await send("GET", "/api/me?_ia_model=claude-haiku-5-5", w);
    assert.equal(a.status, 200, a.text);
    const b = await send("GET", "/api/me?_ia_model=claude-haiku-5-5", w);
    assert.equal(b.status, 200, b.text);
    const ran = runs.filter((x) => x.kind === "http");
    assert.deepEqual(ran.map((x) => x.model), ["claude-haiku-5-5", "claude-haiku-5-5"], "each is a run of its own on the model asked for, never a cached answer");
    assert.deepEqual(ran[0].query, {}, "the app never sees the parameter");
    assert.equal(turns(), before0, "nobody's turn was taken");
    const job = db.prepare("SELECT pin, model FROM jobs WHERE id = ?").get(a.headers.get("x-ia-job")) as { pin: string };
    assert.equal(job.pin, "claude-haiku-5-5");
    // an escalation model (the attack and ops slots') isn't offered, and isn't taken
    assert.equal((await send("GET", "/api/me?_ia_model=claude-opus-5-5", visitor())).status, 400);
    // a model the site doesn't run is refused before anything is queued
    const jobs = () => (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
    const n0 = jobs();
    const no = await send("GET", "/api/me?_ia_model=acme/chat-only", visitor());
    assert.equal(no.status, 400);
    assert.ok(no.json.models.includes("openai/gpt-5"));
    assert.equal(jobs(), n0);
    // nor the owner's admin route
    assert.equal((await send("POST", `${ROUTE}?_ia_model=openai/gpt-5`, owner, { body: { models: { default: null } }, headers: auth })).status, 400);
    assert.equal(jobs(), n0);
    // on alert, a visitor's request runs on the alert models: it can't ask for a smaller one; the owner can
    writeHold(db, "pin", { level: "elevated", until: Date.now() + 60_000, by: "operator", reason: "test" });
    gw.alerts.assess();
    assert.equal((await send("GET", "/_ia/info/models", visitor())).json.retry.ok, false);
    const on = await send("GET", "/api/me?_ia_model=claude-haiku-5-5", visitor());
    assert.equal(on.status, 409, on.text);
    assert.equal(jobs(), n0);
    runs.length = 0;
    const own = await send("GET", "/api/me?_ia_model=claude-haiku-5-5", owner, { headers: auth });
    assert.equal(own.status, 200, own.text);
    assert.deepEqual(runs.filter((x) => x.kind === "http").map((x) => x.model), ["claude-haiku-5-5"]);
    writeHold(db, "pin", null);
    gw.alerts.assess();
    const r3 = await change({ models: { default: null } });
    assert.equal(r3.status, 200, r3.text);
  });

  it("goes back to the release's models when asked, or from the command line with no model involved", async () => {
    const r = await change({ instruction: "reset everything to the defaults" });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(readPicks(db).picks, {});
    assert.equal((await slot("default")).set_by, "file");
    // `ia models reset` is this write, from another process: both follow it
    writePicks(db, { ops: "openai/gpt-5" }, { by: "operator" });
    worker.follow();
    runs.length = 0;
    worker.scheduleOps();
    for (let i = 0; i < 100 && !runs.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(runs.map((x) => [x.kind, x.model]), [["ops", "openai/gpt-5"]]);
    writePicks(db, {}, { by: "operator" });
  });
});
