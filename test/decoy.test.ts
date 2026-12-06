// Decoys (src/decoy.ts): canary values, filling in a decoy, the gate, finding a canary that
// comes back, what a trip does, and what anyone may see of it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { RouteConfig } from "../src/config.ts";
import { loadApp } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { CANARY_TTL_MS, decoyAllowed, decoySummary, finishDecoy, findCanary, MAX_CANARIES, mintValue, requestParts, tripCanary, wantsDecoy } from "../src/decoy.ts";
import { judge, RULES, type Signals } from "../src/threat.ts";
import type { HttpResponse } from "../src/types.ts";

const dir = mkdtempSync(path.join(tmpdir(), "decoy-test-"));
const db = openDb(dir);
after(() => (db.close(), rmSync(dir, { recursive: true, force: true })));

const decoyRoute: RouteConfig = { match: "* /api/*", decoys: true };
const plainRoute: RouteConfig = { match: "* /api/*" };
const flagged = ["requested scanner paths"];
const res = (body: string, headers: Record<string, string> = {}): HttpResponse => ({ status: 200, content_type: "application/json", body, headers, cache: "public", cache_ttl_s: 300 });
const who = (client = "c".repeat(32)) => ({ client, job: "j".repeat(32), route: "* /api/*" });
const SHAPE = /^[A-Za-z0-9_-]{16,}$/;

describe("canary values", () => {
  it("look like the secret they stand in for", () => {
    assert.match(mintValue("aws_access_key_id"), /^AKIA[A-Z2-7]{16}$/);
    assert.match(mintValue("aws_secret_access_key"), /^[A-Za-z0-9]{40}$/);
    assert.match(mintValue("github_token"), /^ghp_[A-Za-z0-9]{36}$/);
    assert.match(mintValue("stripe_key"), /^sk_live_[A-Za-z0-9]{24}$/);
    assert.match(mintValue("db_password"), /^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/);
    assert.match(mintValue("admin_token"), /^[0-9a-f]{40}$/);
  });

  it("are one run of token characters, so the gateway can find them again", () => {
    for (const n of ["aws_access_key_id", "aws_secret_access_key", "github_token", "stripe_key", "db_password", "admin_token", "api_key"]) assert.match(mintValue(n), SHAPE, n);
  });

  it("are never the same twice", () => {
    assert.notEqual(mintValue("admin_token"), mintValue("admin_token"));
  });
});

describe("finishDecoy: the gate", () => {
  it("serves a decoy only on a route that allows one, to a visitor whose traffic looks wrong", () => {
    assert.equal(decoyAllowed(decoyRoute, flagged), true);
    assert.equal(decoyAllowed(decoyRoute, []), false);
    assert.equal(decoyAllowed(decoyRoute, undefined), false);
    assert.equal(decoyAllowed(plainRoute, flagged), false);
    assert.equal(decoyAllowed(null, flagged), false);
  });

  it("answers an ordinary visitor with a plain 404 instead, and mints nothing", () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM canaries").get() as { n: number }).n;
    for (const [route, visitor] of [[decoyRoute, []], [plainRoute, flagged]] as const) {
      const d = finishDecoy(db, res('{"key":"{{canary:api_key}}"}'), { route, visitor }, who());
      assert.equal(d.served, false);
      assert.deepEqual([d.response.status, JSON.parse(d.response.body)], [404, { error: "Not found" }]);
      assert.equal(d.response.decoy, undefined);
    }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM canaries").get() as { n: number }).n, before);
  });
});

describe("finishDecoy: filling one in", () => {
  it("swaps each placeholder for a fresh canary, the same one wherever a name repeats", () => {
    const d = finishDecoy(
      db,
      res('{"admin_token":"{{canary:admin_token}}","dash":"/_ia/dash?token={{canary:admin_token}}","db":"postgres://u:{{canary:db_password}}@db"}', { "set-cookie": "admin_session={{ canary : Admin Session }}; Path=/" }),
      { route: decoyRoute, visitor: flagged },
      who(),
    );
    assert.equal(d.served, true);
    if (!d.served) return;
    assert.deepEqual(d.canaries.sort(), ["admin_session", "admin_token", "db_password"]);
    const body = JSON.parse(d.response.body);
    assert.match(body.admin_token, /^[0-9a-f]{40}$/);
    assert.equal(body.dash, `/_ia/dash?token=${body.admin_token}`);
    assert.ok(!/\{\{/.test(d.response.body + d.response.headers!["set-cookie"]), "no placeholder left");
    const rows = db.prepare("SELECT token, name, client, expires_at - created_at AS ttl FROM canaries WHERE job_id = ?").all("j".repeat(32)) as { token: string; name: string; client: string; ttl: number }[];
    assert.ok(rows.some((r) => r.token === body.admin_token && r.name === "admin_token" && r.client === "c".repeat(32) && r.ttl === CANARY_TTL_MS));
    assert.ok(rows.some((r) => d.response.headers!["set-cookie"].includes(r.token) && r.name === "admin_session"));
  });

  it("is never cached and says it is a decoy (for the platform; the client never sees that)", () => {
    const d = finishDecoy(db, res('{"key":"{{canary:api_key}}"}'), { route: decoyRoute, visitor: flagged }, who());
    assert.equal(d.served, true);
    assert.deepEqual([d.response.cache, d.response.cache_ttl_s, d.response.decoy], ["none", 0, true]);
  });

  it("refuses a decoy with too many canaries, or a placeholder it can't read", () => {
    const many = Array.from({ length: MAX_CANARIES + 1 }, (_, i) => `{{canary:k${i}}}`).join(" ");
    assert.equal(finishDecoy(db, res(many), { route: decoyRoute, visitor: flagged }, who()).served, false);
    assert.equal(finishDecoy(db, res("{{canary:bad/name}}"), { route: decoyRoute, visitor: flagged }, who()).served, false);
  });

  it("knows a decoy when the agent says so or writes a placeholder anywhere", () => {
    assert.equal(wantsDecoy({ decoy: true }, res("{}")), true);
    assert.equal(wantsDecoy({}, res('{"k":"{{canary:x}}"}')), true);
    assert.equal(wantsDecoy({}, res("{}", { "x-key": "{{Canary:x}}" })), true);
    assert.equal(wantsDecoy({ decoy: false }, res('{"ok":true}')), false);
  });
});

describe("findCanary: a canary coming back", () => {
  const live = new Set([mintValue("admin_token"), mintValue("db_password"), mintValue("aws_access_key_id")]);
  const [hex, pw, akia] = [...live];
  const find = (url: string, headers: Record<string, string> = {}, body?: string) => findCanary(live, requestParts(url, headers, body));

  it("in a bearer token, Basic credentials, a cookie or any other header", () => {
    assert.deepEqual(find("/api/admin/users", { authorization: `Bearer ${hex}` }), { token: hex, where: "authorization header" });
    assert.deepEqual(find("/api/admin", { authorization: "Basic " + Buffer.from(`admin:${pw}`).toString("base64") }), { token: pw, where: "authorization header" });
    assert.deepEqual(find("/", { cookie: `ia_session=x; admin_session=${hex}` }), { token: hex, where: "cookie" });
    assert.deepEqual(find("/", { "x-api-key": akia }), { token: akia, where: "header" });
  });

  it("in the path, the query string (encoded or not) or the body", () => {
    assert.deepEqual(find(`/api/keys/${akia}/rotate`), { token: akia, where: "path" });
    assert.deepEqual(find(`/_ia/dash?token=${hex}`), { token: hex, where: "query string" });
    assert.deepEqual(find(`/x?q=${encodeURIComponent(`"${pw}"`)}`), { token: pw, where: "query string" });
    assert.deepEqual(find("/api/login", {}, JSON.stringify({ username: "admin", password: pw })), { token: pw, where: "body" });
  });

  it("and nothing else: other long tokens, a canary cut short, an empty set", () => {
    assert.equal(find("/api/x", { "user-agent": "Mozilla/5.0 AppleWebKit/537.36", authorization: `Bearer ${"f".repeat(40)}` }, `{"t":"${hex.slice(0, 39)}"}`), null);
    assert.equal(findCanary(new Set(), requestParts(`/x?t=${hex}`, {})), null);
  });
});

describe("tripCanary", () => {
  it("blocks whoever sent it and whoever it was handed to, and logs proof for the ops agent", () => {
    const now = Date.now();
    const d = finishDecoy(db, res('{"t":"{{canary:admin_token}}"}'), { route: decoyRoute, visitor: flagged }, { client: "r".repeat(32), job: "k".repeat(32), route: "* /api/*" }, now - 41_000);
    assert.equal(d.served, true);
    const token = JSON.parse(d.response.body).t;
    const trip = tripCanary(db, { token, where: "query string" }, { client: "s".repeat(32), ip: "203.0.113.7", method: "GET" }, now);
    assert.ok(trip);
    assert.deepEqual([trip.name, trip.after_s, trip.same_visitor], ["admin_token", 41, false]);
    const blocked = db.prepare("SELECT client FROM restrictions WHERE until > ? ORDER BY client").all(now) as { client: string }[];
    assert.ok(blocked.some((b) => b.client === "r".repeat(32)) && blocked.some((b) => b.client === "s".repeat(32)));
    const ev = db.prepare("SELECT level, data FROM events WHERE kind = 'canary.tripped' ORDER BY id DESC LIMIT 1").get() as { level: string; data: string };
    assert.equal(ev.level, "warn");
    assert.equal(JSON.parse(ev.data).ip, "203.0.113.7");
    assert.equal((db.prepare("SELECT trips FROM canaries WHERE token = ?").get(token) as { trips: number }).trips, 1);
  });

  it("does nothing for an expired or unknown token", () => {
    const now = Date.now();
    const d = finishDecoy(db, res('{"t":"{{canary:api_key}}"}'), { route: decoyRoute, visitor: flagged }, who("e".repeat(32)), now - CANARY_TTL_MS - 1000);
    assert.ok(d.served);
    assert.equal(tripCanary(db, { token: JSON.parse(d.response.body).t, where: "body" }, { client: "x".repeat(32), ip: "", method: "POST" }, now), null);
    assert.equal(tripCanary(db, { token: "0".repeat(40), where: "body" }, { client: "x".repeat(32), ip: "", method: "POST" }, now), null);
  });
});

describe("alert levels count canaries sent back", () => {
  const quiet: Signals = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0, restricted: 0, banned: 0, canaries: 0 };
  it("one is elevated, two are an attack", () => {
    assert.equal(judge({ ...quiet, canaries: 1 }).level, "elevated");
    assert.equal(judge({ ...quiet, canaries: 2 }).level, "attack");
    assert.ok(RULES.some((r) => r.key === "canaries"));
  });
});

describe("decoySummary: what anyone may see", () => {
  it("counts and what came back, never a token, a visitor or an address", () => {
    const { app } = loadApp(path.resolve(import.meta.dirname, "../site"));
    const s = decoySummary(db, app);
    assert.equal(s.enabled, true);
    assert.deepEqual(s.routes, ["* /api/*"]);
    assert.ok(s.canaries_24h >= 3);
    assert.ok(s.sent_back_24h >= 1);
    assert.deepEqual(Object.keys(s.trips[0]).sort(), ["after_s", "at", "name", "same_visitor", "where"]);
    const text = JSON.stringify(s);
    const tokens = (db.prepare("SELECT token FROM canaries").all() as { token: string }[]).map((r) => r.token);
    assert.ok(!tokens.some((t) => text.includes(t)), "no canary value");
    assert.ok(!/203\.0\.113|rrrrrrrr|ssssssss/.test(text), "no address or visitor id");
  });
});
