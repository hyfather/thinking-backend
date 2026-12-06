// Decoys (src/decoy.ts): canary values, filling in a decoy, the gate, finding a canary that
// comes back (and not counting one a third party planted), what a trip does, the live index,
// the robots.txt lure, and what anyone may see of it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { AccessContext } from "../src/access.ts";
import type { RouteConfig } from "../src/config.ts";
import { loadApp } from "../src/config.ts";
import { event, openDb } from "../src/db.ts";
import {
  browserCrossSite,
  CANARY_TTL_MS,
  CanaryIndex,
  canaryId,
  DECOYS_PER_HOUR,
  decoyAllowed,
  decoySummary,
  findCanary,
  finishDecoy,
  MAX_CANARIES,
  mintValue,
  requestParts,
  robotsTraps,
  tripCanary,
  wantsDecoy,
} from "../src/decoy.ts";
import { AlertMonitor, judge, RULES, type Signals, visitorFlags } from "../src/threat.ts";
import type { HttpResponse } from "../src/types.ts";

const dir = mkdtempSync(path.join(tmpdir(), "decoy-test-"));
const db = openDb(dir);
after(() => (db.close(), rmSync(dir, { recursive: true, force: true })));

const SITE = path.resolve(import.meta.dirname, "../site");
const decoyRoute: RouteConfig = { match: "* /api/*", decoys: true };
const plainRoute: RouteConfig = { match: "* /api/*" };
const allowed = { route: decoyRoute, allowed: true };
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

describe("the gate", () => {
  it("allows a decoy only on a route that allows one, to a flagged visitor, a few times an hour", () => {
    const flagged = ["requested scanner paths"];
    assert.equal(decoyAllowed(decoyRoute, flagged), true);
    assert.equal(decoyAllowed(decoyRoute, flagged, DECOYS_PER_HOUR - 1), true);
    assert.equal(decoyAllowed(decoyRoute, flagged, DECOYS_PER_HOUR), false, "this hour's decoys used up");
    assert.equal(decoyAllowed(decoyRoute, []), false);
    assert.equal(decoyAllowed(decoyRoute, undefined), false);
    assert.equal(decoyAllowed(plainRoute, flagged), false);
    assert.equal(decoyAllowed(null, flagged), false);
  });

  it("turns a decoy the gateway didn't allow into the app's plain 404, and mints nothing", () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM canaries").get() as { n: number }).n;
    for (const gate of [{ route: decoyRoute, allowed: false }, { route: plainRoute, allowed: true }, { route: null, allowed: true }]) {
      const d = finishDecoy(db, res('{"key":"{{canary:api_key}}"}'), gate, who());
      assert.equal(d.served, false);
      assert.deepEqual([d.response.status, JSON.parse(d.response.body), d.response.cache], [404, { error: "Not found" }, "public"]);
      assert.equal(d.response.decoy, undefined);
    }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM canaries").get() as { n: number }).n, before);
  });
});

describe("finishDecoy: filling one in", () => {
  it("swaps each placeholder for a fresh canary, the same one wherever a name repeats", () => {
    const d = finishDecoy(
      db,
      res('{"admin_token":"{{canary:admin_token}}","dash":"/_ia/dash?token={{canary:admin_token}}","db":"postgres://u:{{CANARY:DB_Password}}@db"}', { "set-cookie": "admin_session={{ canary : Admin Session }}; Path=/" }),
      allowed,
      who(),
    );
    assert.equal(d.served, true);
    if (!d.served) return;
    assert.deepEqual(d.canaries.sort(), ["admin_session", "admin_token", "db_password"]);
    const body = JSON.parse(d.response.body);
    assert.match(body.admin_token, /^[0-9a-f]{40}$/);
    assert.equal(body.dash, `/_ia/dash?token=${body.admin_token}`);
    assert.match(body.db, /^postgres:\/\/u:[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}@db$/);
    assert.ok(!/\{\{/.test(d.response.body + d.response.headers!["set-cookie"]), "no placeholder left");
    const rows = db.prepare("SELECT token, name, client, expires_at - created_at AS ttl FROM canaries WHERE job_id = ?").all("j".repeat(32)) as { token: string; name: string; client: string; ttl: number }[];
    assert.ok(rows.some((r) => r.token === body.admin_token && r.name === "admin_token" && r.client === "c".repeat(32) && r.ttl === CANARY_TTL_MS));
    assert.ok(rows.some((r) => d.response.headers!["set-cookie"].includes(r.token) && r.name === "admin_session"));
  });

  it("is never cached and says it is a decoy (for the platform; the client never sees that)", () => {
    const d = finishDecoy(db, res('{"key":"{{canary:api_key}}"}'), allowed, who());
    assert.equal(d.served, true);
    assert.deepEqual([d.response.cache, d.response.cache_ttl_s, d.response.decoy], ["none", 0, true]);
  });

  it("refuses a decoy with too many canaries, or a placeholder it can't read", () => {
    const many = Array.from({ length: MAX_CANARIES + 1 }, (_, i) => `{{canary:k${i}}}`).join(" ");
    assert.equal(finishDecoy(db, res(many), allowed, who()).served, false);
    assert.equal(finishDecoy(db, res("{{canary:bad/name}}"), allowed, who()).served, false);
  });

  it("can't be made to backtrack for seconds by a long run of spaces", () => {
    for (const evil of ["{{canary:" + " ".repeat(200_000), "{{canary:a" + " ".repeat(200_000) + "x", "{{ canary : " + "a ".repeat(100_000)]) {
      const t = performance.now();
      const d = finishDecoy(db, res(evil), allowed, who());
      assert.ok(performance.now() - t < 500, `${(performance.now() - t).toFixed(0)} ms`);
      assert.equal(d.served, false, "unreadable, so refused");
    }
  });

  it("knows a decoy when the agent says so or writes a placeholder anywhere", () => {
    assert.equal(wantsDecoy({ decoy: true }, res("{}")), true);
    assert.equal(wantsDecoy({}, res('{"k":"{{canary:x}}"}')), true);
    assert.equal(wantsDecoy({}, res("{}", { "x-key": "{{Canary:x}}" })), true);
    assert.equal(wantsDecoy({}, { ...res("{}"), content_type: "text/plain; {{canary:x}}" }), true);
    assert.equal(wantsDecoy({ decoy: false }, res('{"ok":true}')), false);
  });
});

describe("findCanary: a canary coming back", () => {
  const live = new Set([mintValue("admin_token"), mintValue("db_password"), mintValue("aws_access_key_id")]);
  const [hex, pw, akia] = [...live];
  const has = (t: string) => live.has(t);
  const find = (url: string, headers: Record<string, string> = {}, body?: string, crossSite = false) => findCanary(has, requestParts(url, headers, body), crossSite);

  it("in a bearer token, Basic credentials (either base64 alphabet), a cookie or any other header", () => {
    assert.deepEqual(find("/api/admin/users", { authorization: `Bearer ${hex}` }), { token: hex, where: "authorization header" });
    assert.deepEqual(find("/api/admin", { authorization: "Basic " + Buffer.from(`admin:${pw}`).toString("base64") }), { token: pw, where: "authorization header" });
    assert.deepEqual(find("/api/admin", { authorization: "Basic " + Buffer.from(`admin:${pw}??>`).toString("base64url") }), { token: pw, where: "authorization header" });
    assert.deepEqual(find("/", { cookie: `ia_session=x; admin_session=${hex}` }), { token: hex, where: "cookie" });
    assert.deepEqual(find("/", { "x-api-key": akia }), { token: akia, where: "header" });
  });

  it("in the path, the query string or the body, however it is encoded", () => {
    assert.deepEqual(find(`/api/keys/${akia}/rotate`), { token: akia, where: "path" });
    assert.deepEqual(find(`/_ia/dash?token=${hex}`), { token: hex, where: "query string" });
    assert.deepEqual(find(`/x?q=${encodeURIComponent(`"${pw}"`)}`), { token: pw, where: "query string" });
    // one malformed escape elsewhere in the query doesn't hide it
    assert.deepEqual(find(`/x?t=${[...hex].map((c) => "%" + c.charCodeAt(0).toString(16)).join("")}&z=%`), { token: hex, where: "query string" });
    assert.deepEqual(find("/api/login", { "content-type": "application/json" }, JSON.stringify({ username: "admin", password: pw })), { token: pw, where: "body" });
    // JSON escapes are the same characters to the app
    const escaped = `{"password":"${[...pw].map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("")}"}`;
    assert.deepEqual(find("/api/login", { "content-type": "application/json" }, escaped), { token: pw, where: "body" });
    assert.deepEqual(find("/api/login", { "content-type": "application/x-www-form-urlencoded" }, `user=admin&pass=${encodeURIComponent(pw)}`), { token: pw, where: "body" });
  });

  it("and nothing else: other long tokens, a canary cut short", () => {
    assert.equal(find("/api/x", { "user-agent": "Mozilla/5.0 AppleWebKit/537.36", authorization: `Bearer ${"f".repeat(40)}` }, `{"t":"${hex.slice(0, 39)}"}`), null);
  });

  it("from another site's page only where that page couldn't have put it: a header, a cookie, a JSON body", () => {
    // an <img>, a link or a form on someone else's page: the URL and simple bodies don't count
    assert.equal(find(`/api/x?t=${hex}`, {}, undefined, true), null);
    assert.equal(find(`/api/keys/${hex}`, {}, undefined, true), null);
    assert.equal(find("/api/login", { "content-type": "text/plain" }, `{"password":"${pw}"}`, true), null);
    assert.equal(find("/api/login", {}, `password=${pw}`, true), null);
    // a browser won't send these cross-site without asking first (and this site never says yes)
    assert.deepEqual(find("/api/x", { authorization: `Bearer ${hex}` }, undefined, true), { token: hex, where: "authorization header" });
    assert.deepEqual(find("/api/x", { cookie: `s=${hex}` }, undefined, true), { token: hex, where: "cookie" });
    assert.deepEqual(find("/api/login", { "content-type": "application/json" }, `{"password":"${pw}"}`, true), { token: pw, where: "body" });
  });

  it("never in Referer or Origin: a browser fills those in from the page it is on, whoever made the link", () => {
    // someone shares https://quiz.example/?x=<canary>: the page's own requests are same-origin and carry it in Referer
    assert.equal(find("/api/me", { referer: `https://quiz.example/?x=${hex}`, "sec-fetch-site": "same-origin" }), null);
    assert.equal(find("/_ia/t", { referer: `https://quiz.example/${akia}` }), null);
    assert.equal(find("/api/x", { origin: `https://${hex}.evil.example` }, undefined, true), null);
    // the visitor's own headers still count
    assert.deepEqual(find("/api/me", { referer: "https://quiz.example/", "x-api-key": hex }), { token: hex, where: "header" });
  });

  it("tells a browser's cross-site request from the visitor's own", () => {
    assert.equal(browserCrossSite({ "sec-fetch-site": "cross-site" }), true);
    assert.equal(browserCrossSite({ "sec-fetch-site": "same-site" }), true);
    assert.equal(browserCrossSite({ "sec-fetch-site": "same-origin", referer: "https://evil.example/" }), false);
    assert.equal(browserCrossSite({ "sec-fetch-site": "none" }), true, "a link opened from an email or a chat app");
    assert.equal(browserCrossSite({}), false, "a script");
    assert.equal(browserCrossSite({ host: "quiz.example", referer: "https://evil.example/page" }), true);
    assert.equal(browserCrossSite({ host: "quiz.example", referer: "https://quiz.example/info" }), false);
    assert.equal(browserCrossSite({ host: "backend.modal.run", "x-forwarded-host": "quiz.example", referer: "https://quiz.example/" }), false);
  });
});

describe("CanaryIndex: the gateway's live canaries", () => {
  it("loads only what is new, forgets what expired, and acts once per canary and sender an hour", () => {
    const ix = new CanaryIndex();
    ix.load(db);
    const n = ix.size;
    const d = finishDecoy(db, res('{"t":"{{canary:fresh_token}}"}'), allowed, who("i".repeat(32)));
    assert.ok(d.served);
    const token = JSON.parse(d.response.body).t;
    assert.equal(ix.has(token), false);
    ix.load(db);
    assert.equal(ix.size, n + 1);
    assert.equal(ix.has(token), true);
    assert.equal(ix.has(token, Date.now() + CANARY_TTL_MS + 1000), false, "expired");
    ix.sweep(Date.now() + CANARY_TTL_MS + 1000);
    assert.equal(ix.size, 0);
    ix.reload(db);
    assert.equal(ix.has(token), true);
    const t0 = Date.now();
    assert.equal(ix.firstSend(token, "a"), true);
    assert.equal(ix.firstSend(token, "a"), false, "the same sender again");
    assert.equal(ix.firstSend(token, "b"), true, "another sender");
    assert.equal(ix.firstSend(token, "a", t0 + 61 * 60_000), true, "an hour later");
    ix.forget(token, "b");
    assert.equal(ix.firstSend(token, "b"), true, "a send that couldn't be recorded is tried again next time");
  });
});

describe("tripCanary", () => {
  it("blocks whoever sent it and whoever it was handed to, and logs proof for the ops agent", () => {
    const now = Date.now();
    const d = finishDecoy(db, res('{"t":"{{canary:admin_token}}"}'), allowed, { client: "r".repeat(32), job: "k".repeat(32), route: "* /api/*" }, now - 41_000);
    assert.equal(d.served, true);
    const token = JSON.parse(d.response.body).t;
    const trip = tripCanary(db, { token, where: "query string" }, { client: "s".repeat(32), ip: "203.0.113.7", method: "GET" }, now);
    assert.ok(trip);
    assert.deepEqual([trip.name, trip.after_s, trip.same_visitor], ["admin_token", 41, false]);
    const blocked = db.prepare("SELECT client FROM restrictions WHERE until > ? ORDER BY client").all(now) as { client: string }[];
    assert.ok(blocked.some((b) => b.client === "r".repeat(32)) && blocked.some((b) => b.client === "s".repeat(32)));
    const ev = db.prepare("SELECT level, data FROM events WHERE kind = 'canary.tripped' ORDER BY id DESC LIMIT 1").get() as { level: string; data: string };
    assert.equal(ev.level, "warn");
    assert.deepEqual([JSON.parse(ev.data).ip, JSON.parse(ev.data).canary], ["203.0.113.7", canaryId(token)]);
    assert.equal((db.prepare("SELECT trips FROM canaries WHERE token = ?").get(token) as { trips: number }).trips, 1);
  });

  it("does nothing for an expired or unknown token", () => {
    const now = Date.now();
    const d = finishDecoy(db, res('{"t":"{{canary:api_key}}"}'), allowed, who("e".repeat(32)), now - CANARY_TTL_MS - 1000);
    assert.ok(d.served);
    assert.equal(tripCanary(db, { token: JSON.parse(d.response.body).t, where: "body" }, { client: "x".repeat(32), ip: "", method: "POST" }, now), null);
    assert.equal(tripCanary(db, { token: "0".repeat(40), where: "body" }, { client: "x".repeat(32), ip: "", method: "POST" }, now), null);
  });
});

describe("alert levels count canaries sent back", () => {
  const quiet: Signals = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0, restricted: 0, banned: 0, canaries: 0, tripped: 0, duress: 0 };
  it("one is elevated, two are an attack", () => {
    assert.equal(judge({ ...quiet, canaries: 1 }).level, "elevated");
    assert.equal(judge({ ...quiet, canaries: 2 }).level, "attack");
    assert.ok(RULES.some((r) => r.key === "canaries"));
  });

  it("count distinct canaries: one sent again under new user agents is still one", () => {
    const d2 = openDb(mkdtempSync(path.join(tmpdir(), "decoy-alert-")));
    for (const client of ["aaaa", "bbbb", "cccc"]) event(d2, "warn", "canary.tripped", { canary: "c0ffee000001", client });
    const m = new AlertMonitor(d2, () => ({ probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0 }));
    assert.deepEqual([m.assess().signals.canaries, m.current.level], [1, "elevated"]);
    event(d2, "warn", "canary.tripped", { canary: "c0ffee000002", client: "aaaa" });
    assert.deepEqual([m.assess().signals.canaries, m.current.level], [2, "attack"]);
    d2.close();
  });
});

describe("the robots.txt lure", () => {
  it("reads the paths robots.txt disallows, and flags a visitor who goes there", () => {
    assert.deepEqual(robotsTraps(SITE), ["/api/admin"]);
    assert.deepEqual(robotsTraps(path.join(dir, "nowhere")), []);
    const a = { client: { probes: [], traps: ["/api/admin/"] }, recent_agent_decisions: [] } as unknown as AccessContext;
    assert.deepEqual(visitorFlags(a), ["requested a path robots.txt asks visitors to stay out of"]);
  });
});

describe("decoySummary: what anyone may see", () => {
  it("counts and what came back, never a token, a visitor or an address", () => {
    const { app } = loadApp(SITE);
    const s = decoySummary(db, app);
    assert.equal(s.enabled, true);
    assert.deepEqual(s.routes, ["* /api/*"]);
    assert.ok(s.canaries_24h >= 3);
    assert.ok(s.sent_back_24h >= 1);
    assert.deepEqual(Object.keys(s.trips[0]).sort(), ["after_s", "at", "name", "same_visitor", "where"]);
    const text = JSON.stringify(s);
    const tokens = (db.prepare("SELECT token FROM canaries").all() as { token: string }[]).map((r) => r.token);
    assert.ok(!tokens.some((t) => text.includes(t) || text.includes(canaryId(t))), "no canary value or id");
    assert.ok(!/203\.0\.113|rrrrrrrr|ssssssss/.test(text), "no address or visitor id");
  });
});
