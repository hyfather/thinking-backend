import { randomBytes, randomInt } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { AppConfig, RouteConfig } from "./config.ts";
import { type DB, event } from "./db.ts";
import { errorResponse } from "./queue.ts";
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
//     and only to a visitor whose own traffic looks wrong (src/threat.ts visitorFlags);
//     anyone else gets a plain 404 in its place
//   - a decoy's database writes are thrown away, so it can't change real data
//   - a decoy is never cached, at the gateway or the edge, and never handed to anyone else
//   - a canary placeholder never reaches a client unreplaced

export const CANARY_TTL_MS = 30 * 86_400_000; // a stolen key can surface weeks later
export const MAX_CANARIES = 8; // distinct placeholders in one decoy
export const BLOCK_MINUTES = 60; // how long whoever sends a canary back is turned away

// What the agent writes: {{canary:admin_token}}. Read leniently (case, dashes, spaces), so a
// placeholder the model got slightly wrong is still replaced rather than shown to the client.
const PLACEHOLDER = /\{\{\s*canary\s*:\s*([A-Za-z0-9_. -]{1,60}?)\s*\}\}/g;
const ANY_PLACEHOLDER = /\{\{\s*canary\b/i;
export const canaryPlaceholder = (name: string) => `{{canary:${name}}}`;
const normName = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "token";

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

// The gate: a route that allows decoys, and a visitor the platform has seen doing something
// wrong. `visitor` is threat.ts visitorFlags, computed from the access log, never the request.
export function decoyAllowed(route: RouteConfig | null | undefined, visitor: readonly string[] | null | undefined): boolean {
  return route?.decoys === true && Array.isArray(visitor) && visitor.length > 0;
}

export type DecoyOutcome =
  | { served: true; response: HttpResponse; canaries: string[] }
  | { served: false; response: HttpResponse; why: string };

// Turn the agent's decoy into what the client gets. Served: canaries minted and recorded,
// never cached. Not served: a plain 404, the answer an ordinary visitor gets for a path the
// app doesn't have. Either way the caller must not commit the run's writes.
export function finishDecoy(
  db: DB,
  r: HttpResponse,
  gate: { route: RouteConfig | null; visitor: readonly string[] | null | undefined },
  who: { client: string; job: string; route: string },
  now = Date.now(),
): DecoyOutcome {
  const refuse = (why: string): DecoyOutcome => ({ served: false, response: errorResponse(404, "Not found"), why });
  if (!gate.route?.decoys) return refuse("this route does not allow decoys (site/app.json)");
  if (!decoyAllowed(gate.route, gate.visitor)) return refuse("nothing in this visitor's own traffic looks wrong");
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

const RUN = /[A-Za-z0-9_-]{16,}/g;
const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// Everywhere a request could carry a value it was handed: the path, the query, every header
// (Basic credentials decoded) and the body.
export function requestParts(rawUrl: string, headers: IncomingHttpHeaders, body?: string | null): { where: Where; text: string }[] {
  const parts: { where: Where; text: string }[] = [];
  const q = rawUrl.indexOf("?");
  parts.push({ where: "path", text: decode(q < 0 ? rawUrl : rawUrl.slice(0, q)) });
  if (q >= 0) parts.push({ where: "query string", text: decode(rawUrl.slice(q + 1).replace(/\+/g, " ")) });
  for (const [k, v] of Object.entries(headers)) {
    const val = Array.isArray(v) ? v.join("\n") : (v ?? "");
    if (!val) continue;
    if (k === "authorization") {
      parts.push({ where: "authorization header", text: val });
      const basic = /^\s*basic\s+([A-Za-z0-9+/=]{4,})\s*$/i.exec(val);
      if (basic) parts.push({ where: "authorization header", text: Buffer.from(basic[1], "base64").toString("utf8") });
    } else parts.push({ where: k === "cookie" ? "cookie" : "header", text: k === "cookie" ? decode(val) : val });
  }
  if (body) parts.push({ where: "body", text: body });
  return parts;
}

// Every run of token characters looked up in the set of live canaries: no false positives,
// and nothing to do while no decoy has been served.
export function findCanary(live: ReadonlySet<string>, parts: { where: Where; text: string }[]): CanaryHit | null {
  if (!live.size) return null;
  for (const p of parts) {
    if (!p.text) continue;
    for (const m of p.text.matchAll(RUN)) if (live.has(m[0])) return { token: m[0], where: p.where };
  }
  return null;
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
// event counts toward the alert level (src/threat.ts) and goes to the ops agent with the
// address, so it can ban one that keeps coming back. Null if the token is unknown or expired.
export function tripCanary(db: DB, hit: CanaryHit, who: { client: string; ip: string; method: string }, now = Date.now()): Trip | null {
  const c = db.prepare("SELECT name, client, job_id, route, created_at, expires_at FROM canaries WHERE token = ?").get(hit.token) as
    | { name: string; client: string; job_id: string; route: string; created_at: number; expires_at: number }
    | undefined;
  if (!c || c.expires_at <= now) return null;
  db.prepare("UPDATE canaries SET trips = trips + 1, tripped_at = COALESCE(tripped_at, ?) WHERE token = ?").run(now, hit.token);
  const until = now + BLOCK_MINUTES * 60_000;
  const reason = `sent back the canary "${c.name}" from a decoy (${hit.where})`;
  const restrict = db.prepare(
    `INSERT INTO restrictions (client, until, reason, job_id, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(client) DO UPDATE SET until = MAX(restrictions.until, excluded.until), reason = excluded.reason, job_id = excluded.job_id`,
  );
  for (const client of new Set([who.client, c.client])) restrict.run(client, until, reason, c.job_id, now);
  const trip: Trip = { name: c.name, where: hit.where, after_s: Math.max(0, Math.round((now - c.created_at) / 1000)), same_visitor: who.client === c.client, receiver: c.client, job_id: c.job_id };
  event(db, "warn", "canary.tripped", {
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
    trips,
  };
}
