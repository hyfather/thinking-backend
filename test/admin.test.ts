// The owner's model picks (src/admin.ts) and the Vercel AI Gateway routing behind them
// (src/aigateway.ts): which way a model id goes, what a run on a gateway model costs, what the
// picks do to a release's settings, and which picks are refused before they are tried.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { applyPicks, changes, fileModel, modelChoices, pickProblem, picksVersion, readPicks, slotViews, writePicks } from "../src/admin.ts";
import { gatewayEnv, gatewayId, isClaude, parseCatalog, priceUsage, routeModel } from "../src/aigateway.ts";
import { type AppConfig, levelSettings, loadApp, validateApp } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { takeTurn, type Turn } from "../src/worker.ts";

const SITE = path.resolve(import.meta.dirname, "../site");
const gw = (o: Partial<{ key: string; direct: boolean }> = {}) => ({ aiGatewayKey: o.key ?? "", aiGatewayUrl: "https://gw.test", aiGatewayClaudeUrl: "https://gw.test/claude-code", directCredentials: o.direct ?? false });
const RAW = {
  data: [
    { id: "openai/gpt-5", name: "GPT-5", owned_by: "openai", type: "language", context_window: 400000, tags: ["tool-use"], pricing: { input: "0.00000125", output: "0.00001", input_cache_read: "0.000000125" } },
    { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5", type: "language", tags: ["tool-use", "vision"], pricing: { input: "0.000001", output: "0.000005", input_cache_read: "0.0000001", input_cache_write: "0.00000125" } },
    { id: "acme/chat-only", name: "Chat Only", type: "language", tags: ["reasoning"], pricing: { input: "0.0000001", output: "0.0000002" } },
    { id: "openai/text-embedding-3", type: "embedding", pricing: { input: "0.00000002" } },
    { id: "no-slash", type: "language" },
  ],
};

describe("which way a model id goes", () => {
  it("names a plain Claude id the way the gateway does", () => {
    assert.equal(gatewayId("claude-haiku-5-5"), "anthropic/claude-haiku-5.5");
    assert.equal(gatewayId("claude-opus-5"), "anthropic/claude-opus-5");
    assert.equal(gatewayId("claude-opus-5-5-fast"), "anthropic/claude-opus-5.5-fast");
    assert.equal(gatewayId("openai/gpt-5"), "openai/gpt-5");
    assert.equal(gatewayId("us.anthropic.claude-haiku-4-5-20251001-v1:0"), null);
  });

  it("sends a gateway id through the gateway, and only with its key", () => {
    assert.deepEqual(routeModel(gw({ key: "k", direct: true }), "openai/gpt-5"), { via: "gateway", model: "openai/gpt-5" });
    const none = routeModel(gw({ direct: true }), "openai/gpt-5");
    assert.equal(none.via, "none");
    assert.match((none as { why: string }).why, /AI_GATEWAY_API_KEY/);
  });

  it("sends a plain Claude id straight to Anthropic when it can, through the gateway when that is all there is", () => {
    assert.deepEqual(routeModel(gw({ key: "k", direct: true }), "claude-haiku-5-5"), { via: "direct", model: "claude-haiku-5-5" });
    assert.deepEqual(routeModel(gw({ key: "k" }), "claude-haiku-5-5"), { via: "gateway", model: "anthropic/claude-haiku-5.5" });
    assert.deepEqual(routeModel(gw(), "claude-haiku-5-5"), { via: "direct", model: "claude-haiku-5-5" });
  });

  it("points Claude Code at the gateway without leaking the other credentials", () => {
    const env = gatewayEnv(gw({ key: "vck_1" }), { PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant", AWS_SECRET_ACCESS_KEY: "x", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "https://elsewhere", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    assert.deepEqual(env, { PATH: "/bin", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ANTHROPIC_BASE_URL: "https://gw.test/claude-code", ANTHROPIC_AUTH_TOKEN: "vck_1", ANTHROPIC_API_KEY: "" });
  });

  it("knows a Claude model by its id, wherever it is served from", () => {
    assert.ok(isClaude("claude-opus-5-5") && isClaude("anthropic/claude-opus-5.5") && isClaude("us.anthropic.claude-opus-5-5-v1:0"));
    assert.ok(!isClaude("openai/gpt-5") && !isClaude("zai/glm-5.3"));
  });
});

describe("the catalog", () => {
  const list = parseCatalog(RAW);

  it("keeps the language models, with prices per million tokens", () => {
    assert.deepEqual(list.map((m) => m.id), ["acme/chat-only", "anthropic/claude-haiku-5.5", "openai/gpt-5"]);
    const g = list.find((m) => m.id === "openai/gpt-5")!;
    assert.deepEqual([g.usd_in, g.usd_out, g.usd_cache_read, g.usd_cache_write, g.tools, g.creator], [1.25, 10, 0.125, null, true, "openai"]);
    assert.equal(list.find((m) => m.id === "acme/chat-only")!.tools, false);
    assert.throws(() => parseCatalog({ nope: 1 }));
  });

  it("prices a run from the tokens it used", () => {
    const g = list.find((m) => m.id === "openai/gpt-5")!;
    // 10k fresh input, 2k output, 40k read from cache, 1k written to it (no price: charged as input)
    assert.equal(priceUsage(g, { input: 10_000, output: 2_000, cache_read: 40_000, cache_write: 1_000 }), 0.03875);
    assert.equal(priceUsage(null, { input: 1, output: 1, cache_read: 0, cache_write: 0 }), null);
  });
});

describe("picks over a release's settings", () => {
  const base = loadApp(SITE).app;

  it("leaves the release alone when nothing is picked", () => {
    assert.equal(applyPicks(base, {}), base);
  });

  it("puts each pick where its slot runs, and nowhere else", () => {
    const app = applyPicks(base, { default: "openai/gpt-5", attack: "google/gemini-3.1-pro-preview", ops: "anthropic/claude-sonnet-5.5" });
    assert.equal(levelSettings(app, null, "calm").model, "openai/gpt-5");
    assert.equal(levelSettings(app, null, "elevated").model, fileModel(base, "elevated"));
    assert.equal(levelSettings(app, null, "attack").model, "google/gemini-3.1-pro-preview");
    assert.equal(app.ops_model, "anthropic/claude-sonnet-5.5");
    assert.equal(base.model, fileModel(base, "default"), "the release's own settings are untouched");
    assert.deepEqual(validateApp(app), []);
  });

  it("drops a fallback that the pick would equal", () => {
    const b = { ...structuredClone(base), fallback_model: "claude-sonnet-5-5" } as AppConfig;
    assert.equal(applyPicks(b, { default: "claude-sonnet-5-5" }).fallback_model, null);
  });

  it("puts a slot with several models in the rotation, its first standing in for it everywhere else", () => {
    const app = applyPicks(base, { default: ["openai/gpt-5", "claude-haiku-5-5"], attack: ["claude-opus-5-5"], ops: "claude-sonnet-5-5" });
    assert.equal(app.model, "openai/gpt-5");
    assert.deepEqual(app.rotation, { default: ["openai/gpt-5", "claude-haiku-5-5"] }, "a list of one is just that model");
    assert.equal(levelSettings(app, null, "attack").model, "claude-opus-5-5");
    assert.equal(base.rotation, undefined, "the release's own settings are untouched");
    assert.deepEqual(validateApp(app), []);
  });

  it("lists every model a slot takes turns over, and a problem with any of them", () => {
    const v = slotViews(base, { default: ["claude-haiku-5-5", "openai/gpt-5"] }, gw({ direct: true }));
    const d = v.find((s) => s.slot === "default")!;
    assert.deepEqual(d.models.map((m) => [m.model, m.via]), [["claude-haiku-5-5", "anthropic"], ["openai/gpt-5", "unreachable"]]);
    assert.equal(d.model, "claude-haiku-5-5");
    assert.match(d.problem ?? "", /^openai\/gpt-5: .*AI_GATEWAY_API_KEY/);
    assert.deepEqual(v.find((s) => s.slot === "ops")!.models.map((m) => m.model), [base.ops_model]);
  });

  it("offers only the standard models to run a request again on: the calm slot's, never an escalation model", () => {
    const app = applyPicks(base, { default: ["openai/gpt-5", "claude-haiku-5-5"], elevated: "google/gemini-3-pro", ops: "claude-sonnet-5-5" });
    assert.deepEqual(modelChoices(app), [{ model: "openai/gpt-5", slots: ["default"] }, { model: "claude-haiku-5-5", slots: ["default"] }]);
    assert.deepEqual(modelChoices(applyPicks(base, { default: "openai/gpt-5" })).map((x) => x.model), ["openai/gpt-5"]);
    const offered = modelChoices(base).map((x) => x.model);
    assert.deepEqual(offered, [base.model]);
    for (const l of ["elevated", "attack"] as const) assert.ok(!offered.includes(levelSettings(base, null, l).model), `${l}'s model isn't offered`);
    assert.ok(!offered.includes(base.ops_model));
  });

  it("says how each slot is reached", () => {
    const v = slotViews(base, { default: "openai/gpt-5" }, gw({ direct: true }));
    const d = v.find((s) => s.slot === "default")!;
    assert.deepEqual([d.set_by, d.via, d.file_model], ["admin", "unreachable", base.model]);
    assert.match(d.problem ?? "", /AI_GATEWAY_API_KEY/);
    assert.deepEqual(v.filter((s) => s.slot !== "default").map((s) => [s.set_by, s.via]), [["file", "anthropic"], ["file", "anthropic"], ["file", "anthropic"]]);
    assert.equal(slotViews(base, {}, gw({ key: "k" })).find((s) => s.slot === "ops")!.sent_as, gatewayId(base.ops_model));
  });
});

describe("a pick that is refused before it is tried", () => {
  const list = parseCatalog(RAW);

  it("refuses what isn't an id, what this backend can't reach, what the catalog lacks and what can't call tools", () => {
    assert.match(pickProblem(gw({ key: "k" }), list, "gpt 5; rm -rf") ?? "", /not a model id/);
    assert.match(pickProblem(gw({ direct: true }), null, "openai/gpt-5") ?? "", /AI_GATEWAY_API_KEY is not set/);
    assert.match(pickProblem(gw({ key: "k" }), list, "openai/gpt-6") ?? "", /no model "openai\/gpt-6" \(close: openai\/gpt-5\)/);
    assert.match(pickProblem(gw({ key: "k" }), list, "acme/chat-only") ?? "", /can't call tools/);
  });

  it("lets through a catalog model that can call tools, and a plain Claude id", () => {
    assert.equal(pickProblem(gw({ key: "k" }), list, "openai/gpt-5"), null);
    assert.equal(pickProblem(gw({ key: "k" }), list, "claude-haiku-5-5"), null, "through the gateway, under its name there");
    assert.equal(pickProblem(gw({ direct: true }), null, "claude-opus-5-5"), null);
    assert.equal(pickProblem(gw({ key: "k" }), null, "openai/whatever"), null, "no catalog to check against: the trial run decides");
  });
});

describe("what is stored", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "admin-ut-"));
  const db = openDb(dir);
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts with nothing picked, and counts every change", () => {
    assert.deepEqual(readPicks(db), { version: 0, picks: {}, updated_at: null, updated_by: null });
    const a = writePicks(db, { default: "openai/gpt-5", nonsense: "x", ops: "not an id!" } as never, { by: "admin:job1", job_id: "job1", note: "calm on gpt-5", probes: [{ model: "openai/gpt-5", ok: true, ms: 900, usd: 0.001 }] });
    assert.deepEqual([a.version, a.picks], [1, { default: "openai/gpt-5" }]);
    assert.equal(writePicks(db, {}, { by: "operator" }).version, 2);
    assert.equal(picksVersion(db), 2);
    const log = changes(db);
    assert.deepEqual(log.map((c) => [c.by, c.before, c.after]), [["operator", { default: "openai/gpt-5" }, {}], ["admin", {}, { default: "openai/gpt-5" }]]);
    assert.equal(log[1].probes[0].model, "openai/gpt-5");
  });

  it("keeps a slot's models in order, once each, a few at most, and one on its own as a plain id", () => {
    const many = ["a/m1", "a/m2", "a/m1", "a/m3", "a/m4", "a/m5", "a/m6", "a/m7"];
    const st = writePicks(db, { default: many, elevated: ["claude-sonnet-5-5"], attack: [] as string[] } as never, { by: "operator" });
    assert.deepEqual(st.picks, { default: ["a/m1", "a/m2", "a/m3", "a/m4", "a/m5", "a/m6"], elevated: "claude-sonnet-5-5" });
    assert.deepEqual(changes(db, 1)[0].after, st.picks);
    writePicks(db, {}, { by: "operator" });
  });
});

describe("an admin route in app.json", () => {
  const base = loadApp(SITE).app;
  const withRoute = (r: object) => validateApp({ ...base, routes: [...base.routes, r] } as AppConfig);

  it("is one exact write path that takes nothing else", () => {
    assert.ok(base.routes.some((r) => r.admin === true), "the quiz has one");
    assert.match(withRoute({ match: "GET /api/x", admin: true }).join("\n"), /only on one exact POST or PUT path/);
    assert.match(withRoute({ match: "POST /api/x/*", admin: true }).join("\n"), /only on one exact POST or PUT path/);
    assert.match(withRoute({ match: "POST /api/x", admin: true, reflexes: true }).join("\n"), /takes none of/);
    assert.match(withRoute({ match: "POST /api/x", admin: true, writes: { users: { insert: "*" } } }).join("\n"), /takes none of/);
    assert.deepEqual(withRoute({ match: "POST /api/x", admin: true }), []);
  });
});

describe("taking turns fairly", () => {
  const M = ["a", "b", "c"];
  it("gives every model one before any gets a second, from a random start", () => {
    const turns = new Map<string, Turn>();
    const got = Array.from({ length: 9 }, () => takeTurn(turns, "default *", M, () => 0.5));
    assert.deepEqual(got, ["b", "c", "a", "b", "c", "a", "b", "c", "a"]);
    assert.equal(takeTurn(new Map(), "k", M, () => 0), "a");
    assert.equal(takeTurn(new Map(), "k", M, () => 0.99), "c");
  });

  it("keeps each route's own turn, so traffic that cycles over routes still reaches every model on every route", () => {
    const turns = new Map<string, Turn>();
    const seen: Record<string, string[]> = { q: [], a: [] };
    // question, answer, question, answer...: one turn for the slot sends every question to one model
    for (let i = 0; i < 12; i++) for (const r of ["q", "a"]) seen[r].push(takeTurn(turns, `default ${r}`, ["x", "y"], () => 0));
    for (const r of ["q", "a"]) for (const m of ["x", "y"]) assert.equal(seen[r].filter((v) => v === m).length, 6, `${r} on ${m}: ${seen[r].join("")}`);
  });

  it("evens out the counts if they ever differ", () => {
    const turns = new Map<string, Turn>([["k", { given: new Map([["a", 3], ["b", 1]]), next: 0 }]]);
    assert.deepEqual([takeTurn(turns, "k", M), takeTurn(turns, "k", M), takeTurn(turns, "k", M)].sort(), ["b", "c", "c"]);
  });
});
