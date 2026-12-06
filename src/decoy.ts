import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import type { AppConfig, RouteConfig } from "./config.ts";
import { type DB, event } from "./db.ts";
import type { HttpResponse } from "./types.ts";

// Decoys: misleading answers for clients that are probing.
//
// The essay behind this repo says the model in the request path "reads the access logs,
// sees one client probing for a pattern, and on the next run it can ... respond with
// intentionally misleading data". That is a decoy: a visitor whose own traffic looks wrong
// asks for something no one should have (an admin endpoint, the configuration, the answer
// key) and gets a convincing, made-up answer instead of a refusal.
//
// Where a decoy would hold a secret, the agent writes a placeholder, {{canary:admin_token}},
// and the platform swaps in a canary token: a fake value that exists nowhere but in that
// one answer. No one has a reason to send it back except someone who took the bait, so the
// first request that carries it is proof rather than a guess. The gateway blocks whoever
// sent it (and whoever the decoy went to), and the site's alert level goes up.
//
// What the platform guarantees, whatever the model does (a prompt-injected agent included):
//   - a decoy is served only on a route that allows decoys (site/app.json "decoys": true),
//     only to a visitor the platform has flagged, and at most DECOYS_PER_HOUR times an hour
//     to each; anyone else gets a plain 404 in its place
//   - a decoy's database writes are thrown away, so it can't change real data
//   - a decoy is never cached, at the gateway or the edge, and never handed to anyone else
//   - a canary placeholder never reaches a client unreplaced
//   - nobody but the site's owner is told that an answer was a decoy (but see README.md: a
//     careful attacker can still spot one)

export const CANARY_TTL_MS = 30 * 86_400_000; // a stolen key can surface weeks later
export const MAX_CANARIES = 8; // distinct placeholders in one decoy
export const BLOCK_MINUTES = 60; // how long whoever sends a canary back is turned away
// Decoys per visitor per hour. Each one is a model run that no cache can answer; after this
// many a visitor gets the plain answers again, from the shared cache.
export const DECOYS_PER_HOUR = 5;

// What the agent writes: {{canary:admin_token}}. Read leniently (case, dashes, a few spaces),
// so a placeholder the model got slightly wrong is still replaced rather than shown to the
// client. Every quantifier is bounded: a run of spaces can't make it backtrack for seconds.
const PLACEHOLDER = /\{\{ {0,3}canary {0,3}: {0,3}([A-Za-z0-9_.-][A-Za-z0-9_. -]{0,58}) {0,3}\}\}/gi;
const ANY_PLACEHOLDER = /\{\{\s*canary\b/i; // anything that starts like one (linear)
export const canaryPlaceholder = (name: string) => `{{canary:${name}}}`;
const normName = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "token";
// A canary's id in the event log: enough to count distinct ones, useless to anyone reading it.
export const canaryId = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 12);

// ---------- minting ----------

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const pick = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");

// A fresh value shaped like the secret it stands in for. Every shape is one unbroken run of
// [A-Za-z0-9_-], at least 16 long, which is how the gateway finds it again (findCanary).
export function mintValue(name: string): string {
  const n = name.toLowerCase();
  if (/aws/.test(n) && /secret/.test(n)) return pick(ALNUM, 40);
  if (/aws|access_key_id|akia/.test(n)) return "AKIA" + pick(B32, 16);
  if (/github|ghp/.test(n)) return "ghp_" + pick(ALNUM, 36);
  if (/stripe|sk_live/.test(n)) return "sk_live_" + pick(ALNUM, 24);
  if (/pass|pwd/.test(n)) return [0, 1, 2, 3].map(() => pick(ALNUM, 4)).join("-");
  return randomBytes(20).toString("hex"); // tokens and keys: 40 hex characters, like the site's own
}

// ---------- the worker's side: is this answer a decoy, may it be served, mint its canaries ----------

const texts = (r: HttpResponse) => [r.body, r.content_type, ...Object.values(r.headers ?? {})];

// The agent marked it a decoy, or wrote a canary placeholder anywhere in it.
export function wantsDecoy(output: unknown, r: HttpResponse): boolean {
  return (output as { decoy?: unknown } | null)?.decoy === true || texts(r).some((t) => ANY_PLACEHOLDER.test(t));
}

// Whether the app has any route that allows decoys (and so whether the agent is told about them).
export const decoysOn = (app: AppConfig): boolean => app.routes.some((r) => r.decoys === true);

// The gate, decided by the gateway when it queues a request and handed to the agent and the
// worker as decoy_allowed: a route that allows decoys, a visitor the platform has flagged
// (src/threat.ts visitorFlags: their traffic and the agent's past refusals, never what the
// request says), and fewer than DECOYS_PER_HOUR decoys for them in the last hour.
export function decoyAllowed(route: RouteConfig | null | undefined, flags: readonly string[] | null | undefined, decoysLastHour = 0): boolean {
  return route?.decoys === true && Array.isArray(flags) && flags.length > 0 && decoysLastHour < DECOYS_PER_HOUR;
}

// What a refused decoy turns into: the answer for a path the app doesn't have, cached the way
// an ordinary 404 is (on a decoy route both go to the edge as private, src/gateway.ts).
export const notFound = (): HttpResponse => ({ status: 404, content_type: "application/json", body: JSON.stringify({ error: "Not found" }), cache: "public", cache_ttl_s: 60 });

export type DecoyOutcome =
  | { served: true; response: HttpResponse; canaries: string[] }
  | { served: false; response: HttpResponse; why: string };

// Turn the agent's decoy into what the client gets. Served: canaries minted and recorded,
// never cached. Refused: a plain 404. Either way the caller must not commit the run's writes.
export function finishDecoy(
  db: DB,
  r: HttpResponse,
  gate: { route: RouteConfig | null; allowed: boolean },
  who: { client: string; job: string; route: string },
  now = Date.now(),
): DecoyOutcome {
  const refuse = (why: string): DecoyOutcome => ({ served: false, response: notFound(), why });
  if (!gate.route?.decoys) return refuse("this route does not allow decoys (site/app.json)");
  if (!gate.allowed) return refuse("decoy_allowed was false: an ordinary visitor, or one who has had this hour's decoys");
  const names = new Set<string>();
  for (const t of texts(r)) for (const m of t.matchAll(PLACEHOLDER)) names.add(normName(m[1]));
  if (names.size > MAX_CANARIES) return refuse(`${names.size} canary placeholders, more than ${MAX_CANARIES}`);
  const minted = [...names].map((name) => ({ name, token: mintValue(name) }));
  const tokenOf = new Map(minted.map((m) => [m.name, m.token]));
  const fill = (s: string) => s.replace(PLACEHOLDER, (_, n: string) => tokenOf.get(normName(n))!);
  const response: HttpResponse = {
    ...r,
    body: fill(r.body),
    content_type: fill(r.content_type),
    headers: Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, fill(v)])),
    cache: "none",
    cache_ttl_s: 0,
    decoy: true,
  };
  if (texts(response).some((t) => ANY_PLACEHOLDER.test(t))) return refuse("a canary placeholder the platform could not read");
  const ins = db.prepare("INSERT INTO canaries (token, name, client, job_id, route, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const m of minted) ins.run(m.token, m.name, who.client, who.job, who.route, now, now + CANARY_TTL_MS);
  return { served: true, response, canaries: minted.map((m) => m.name) };
}

// ---------- the gateway's side: did this request bring a canary back? ----------

export type Where = "authorization header" | "cookie" | "header" | "query string" | "path" | "body";
export interface CanaryHit {
  token: string;
  where: Where;
}
// `forgeable`: another site can make a visitor's browser send this part without the visitor
// meaning to (a link, an <img>, a form). A canary there counts only from a request that isn't
// a browser's cross-site one, or anyone holding a canary could get innocent visitors blocked
// by planting it in a page.
export interface Part {
  where: Where;
  text: string;
  forgeable: boolean;
}

const RUN = /[A-Za-z0-9_-]{16,}/g;
const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
// Each name and value decoded on its own, the way the app reads them: one malformed escape
// doesn't hide the rest.
const params = (s: string) =>
  s
    .split(/[&;]/)
    .flatMap((p) => p.split("="))
    .map((x) => decode(x.replace(/\+/g, " ")))
    .join("\n");
// Every string in a JSON body, unescaped: "a" is an "a" to the app, so it is one here.
function jsonStrings(body: string): string | null {
  const c = body.trimStart()[0];
  if (c !== "{" && c !== "[" && c !== '"') return null;
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  const out: string[] = [];
  const walk = (x: unknown, depth: number): void => {
    if (out.length > 20_000 || depth > 32) return;
    if (typeof x === "string") out.push(x);
    else if (Array.isArray(x)) for (const y of x) walk(y, depth + 1);
    else if (x && typeof x === "object")
      for (const [k, y] of Object.entries(x)) {
        out.push(k);
        walk(y, depth + 1);
      }
  };
  walk(v, 0);
  return out.join("\n");
}
// Bodies a page on another site can make a browser send without asking first (no CORS preflight).
const SIMPLE_BODY = /^\s*(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\b/i;

// Everywhere a request could carry a value it was handed: the path, the query, every header
// (Basic credentials decoded), the body (and the strings in it, if it is JSON or a form).
// Except Referer and Origin: they carry a URL or a host that whoever linked to the page, or
// framed it, chose. A visitor sent to /?q=<canary> has their own page's requests carry it
// back in the Referer, and a site named after a canary is in the Origin of everything it sends.
const NOT_THEIRS = new Set(["referer", "origin"]);
export function requestParts(rawUrl: string, headers: IncomingHttpHeaders, body?: string | null): Part[] {
  const parts: Part[] = [];
  const q = rawUrl.indexOf("?");
  const p = q < 0 ? rawUrl : rawUrl.slice(0, q);
  parts.push({ where: "path", text: p + "\n" + p.split("/").map(decode).join("/"), forgeable: true });
  if (q >= 0) parts.push({ where: "query string", text: rawUrl.slice(q + 1) + "\n" + params(rawUrl.slice(q + 1)), forgeable: true });
  for (const [k, v] of Object.entries(headers)) {
    const val = Array.isArray(v) ? v.join("\n") : (v ?? "");
    if (!val || NOT_THEIRS.has(k)) continue;
    if (k === "authorization") {
      parts.push({ where: "authorization header", text: val, forgeable: false });
      const basic = /^\s*basic\s+([A-Za-z0-9+/=_-]{4,})\s*$/i.exec(val);
      if (basic) parts.push({ where: "authorization header", text: Buffer.from(basic[1], "base64").toString("utf8"), forgeable: false });
    } else if (k === "cookie") parts.push({ where: "cookie", text: val + "\n" + params(val.replace(/;\s*/g, "&")), forgeable: false });
    else parts.push({ where: "header", text: val, forgeable: false });
  }
  if (body) {
    const type = String(headers["content-type"] ?? "");
    const forgeable = !type.trim() || SIMPLE_BODY.test(type);
    parts.push({ where: "body", text: body, forgeable });
    const strings = jsonStrings(body);
    if (strings) parts.push({ where: "body", text: strings, forgeable });
    if (/^\s*application\/x-www-form-urlencoded/i.test(type)) parts.push({ where: "body", text: params(body), forgeable });
  }
  return parts;
}

// A browser's request made on another site's behalf: Sec-Fetch-Site says so (every current
// browser sends it), or failing that a Referer from another host. "none" counts too: a link
// opened from an email or a chat app arrives that way, as well as one the visitor typed. A
// client can claim any of this; all it buys them is not being caught for a canary in the URL
// or a form body. One in a header, a cookie or a JSON body counts regardless: another site
// can't make a browser send those.
export function browserCrossSite(headers: IncomingHttpHeaders): boolean {
  const site = String(headers["sec-fetch-site"] ?? "").toLowerCase();
  if (site === "cross-site" || site === "same-site" || site === "none") return true;
  if (site) return false; // same-origin: the site's own pages
  const ref = String(headers.referer ?? "");
  if (!ref) return false;
  try {
    const from = new URL(ref).host.toLowerCase();
    const ours = [headers.host, headers["x-forwarded-host"]].map((h) => String(h ?? "").split(",")[0].trim().toLowerCase()).filter(Boolean);
    return !!from && !ours.includes(from);
  } catch {
    return false;
  }
}

// Every run of token characters looked up among the live canaries: no false positives, and
// nothing to do while no decoy has been served.
export function findCanary(live: (token: string) => boolean, parts: Part[], crossSite = false): CanaryHit | null {
  for (const p of parts) {
    if (!p.text || (crossSite && p.forgeable)) continue;
    for (const m of p.text.matchAll(RUN)) if (live(m[0])) return { token: m[0], where: p.where };
  }
  return null;
}

// The live canaries in the gateway's memory. load() reads only what was minted since the
// last call (ids only grow), a lookup checks expiry, sweep() drops the expired ones.
// firstSend() is true once per canary and sender an hour: that is when it gets acted on.
export class CanaryIndex {
  private live = new Map<string, number>(); // token -> expires_at
  private lastId = 0;
  private sent = new Map<string, number>(); // "token|client" -> when it was acted on
  get size(): number {
    return this.live.size;
  }
  load(db: DB, now = Date.now()): void {
    for (;;) {
      const rows = db.prepare("SELECT id, token, expires_at FROM canaries WHERE id > ? ORDER BY id LIMIT 5000").all(this.lastId) as { id: number; token: string; expires_at: number }[];
      for (const r of rows) {
        this.lastId = r.id;
        if (r.expires_at > now) this.live.set(r.token, r.expires_at);
      }
      if (rows.length < 5000) return;
    }
  }
  reload(db: DB, now = Date.now()): void {
    this.live.clear();
    this.lastId = 0;
    this.load(db, now);
  }
  sweep(now = Date.now()): void {
    for (const [t, exp] of this.live) if (exp <= now) this.live.delete(t);
    for (const [k, at] of this.sent) if (now - at >= BLOCK_MINUTES * 60_000) this.sent.delete(k);
  }
  has(token: string, now = Date.now()): boolean {
    const exp = this.live.get(token);
    return exp !== undefined && exp > now;
  }
  // Acting on a send failed (the database was busy): the next one tries again.
  forget(token: string, client: string): void {
    this.sent.delete(`${token}|${client}`);
  }
  firstSend(token: string, client: string, now = Date.now()): boolean {
    const k = `${token}|${client}`;
    const at = this.sent.get(k);
    if (at !== undefined && now - at < BLOCK_MINUTES * 60_000) return false;
    this.sent.set(k, now);
    if (this.sent.size > 50_000) this.sent.delete(this.sent.keys().next().value!);
    return true;
  }
}

export interface Trip {
  name: string;
  where: Where;
  after_s: number; // since the decoy handed it out
  same_visitor: boolean; // sent back by the visitor it was handed to (same address and browser)
  receiver: string;
  job_id: string;
}

// A canary came back: block whoever sent it and whoever it was handed to, and record it. The
// event counts toward the alert level (src/threat.ts, distinct canaries) and goes to the ops
// agent with the address. Null if the token is unknown or expired.
export function tripCanary(db: DB, hit: CanaryHit, who: { client: string; ip: string; method: string }, now = Date.now()): Trip | null {
  const c = db.prepare("SELECT name, client, job_id, route, created_at, expires_at FROM canaries WHERE token = ?").get(hit.token) as
    | { name: string; client: string; job_id: string; route: string; created_at: number; expires_at: number }
    | undefined;
  if (!c || c.expires_at <= now) return null;
  db.prepare("UPDATE canaries SET trips = trips + 1, tripped_at = COALESCE(tripped_at, ?) WHERE token = ?").run(now, hit.token);
  const until = now + BLOCK_MINUTES * 60_000;
  const reason = `sent back the canary "${c.name}" from a decoy (${hit.where})`;
  // by 'canary': the support desk can't lift this one (src/support.ts), whatever it is told.
  const restrict = db.prepare(
    `INSERT INTO restrictions (client, until, reason, job_id, created_at, by) VALUES (?, ?, ?, ?, ?, 'canary')
     ON CONFLICT(client) DO UPDATE SET until = MAX(restrictions.until, excluded.until), reason = excluded.reason, job_id = excluded.job_id, by = 'canary',
       created_at = CASE WHEN restrictions.until <= excluded.created_at THEN excluded.created_at ELSE restrictions.created_at END`,
  );
  for (const client of new Set([who.client, c.client])) restrict.run(client, until, reason, c.job_id, now);
  const trip: Trip = { name: c.name, where: hit.where, after_s: Math.max(0, Math.round((now - c.created_at) / 1000)), same_visitor: who.client === c.client, receiver: c.client, job_id: c.job_id };
  event(db, "warn", "canary.tripped", {
    canary: canaryId(hit.token),
    name: c.name,
    where: hit.where,
    after_s: trip.after_s,
    same_visitor: trip.same_visitor,
    ip: who.ip,
    client: who.client.slice(0, 8),
    receiver: c.client.slice(0, 8),
    method: who.method,
    route: c.route,
    job: c.job_id,
    blocked_min: BLOCK_MINUTES,
  });
  return trip;
}

// ---------- the lure ----------

// Paths robots.txt asks crawlers to stay out of. Nothing is there; a visitor who goes anyway
// read robots.txt looking for what it hides, and the platform flags them (src/threat.ts).
export function robotsTraps(siteDir: string): string[] {
  let text = "";
  try {
    text = readFileSync(path.join(siteDir, "public", "robots.txt"), "utf8");
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*disallow\s*:\s*(\/\S*)/i.exec(line);
    const p = m?.[1].replace(/[*$].*$/, "").replace(/\/+$/, "");
    if (p && p.length > 1) out.add(p);
  }
  return [...out];
}

// ---------- what anyone may see (/info): counts and what came back, never who ----------

export function decoySummary(db: DB, app: AppConfig, now = Date.now()) {
  const day = now - 86_400_000;
  const n = (sql: string, ...a: number[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const trips = (db.prepare("SELECT at, data FROM events WHERE kind = 'canary.tripped' ORDER BY id DESC LIMIT 8").all() as { at: number; data: string }[]).map((e) => {
    const d = JSON.parse(e.data) as Record<string, unknown>;
    return { at: e.at, name: normName(String(d.name ?? "")), where: String(d.where ?? ""), after_s: Number(d.after_s) || 0, same_visitor: !!d.same_visitor };
  });
  return {
    enabled: decoysOn(app),
    routes: app.routes.filter((r) => r.decoys).map((r) => r.match),
    served_24h: n("SELECT COUNT(*) AS n FROM jobs WHERE decoy = 1 AND finished_at > ?", day),
    canaries_24h: n("SELECT COUNT(*) AS n FROM canaries WHERE created_at > ?", day),
    sent_back_24h: n("SELECT COUNT(*) AS n FROM events WHERE kind = 'canary.tripped' AND at > ?", day),
    canary_ttl_days: CANARY_TTL_MS / 86_400_000,
    block_minutes: BLOCK_MINUTES,
    per_visitor_hour: DECOYS_PER_HOUR,
    trips, // the latest
  };
}
