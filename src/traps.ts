import { createHmac } from "node:crypto";
import type { AppConfig, RouteConfig } from "./config.ts";
import { type DB, event } from "./db.ts";
import type { HttpResponse, NormalizedRequest } from "./types.ts";

// Trap streets: what a model-served API does about being copied.
//
// The essay behind this repo opens with it: "AI agents can distill, slurp out, and replicate
// your business before you've had coffee. They can trivially destroy whatever little product
// moat you have left." The quiz's product is its packet: the questions, and for each the
// right answer and why. Code hands that to whoever asks in the right order. A copier only
// has to play badly and quickly, and keep what it is told.
//
// Here the model judging each answer also asks who is answering: a player, who wants the
// score, or a copier, who wants the answers. When it is sure, it marks them (mark_copier).
// It doesn't turn them away: a copier turned away comes back under another name. It keeps
// answering, and on about one question in `one_in` that the platform picks, it makes the
// answer up: a wrong choice revealed as the right one, with an explanation good enough to
// believe. Cartographers call these trap streets: a street that exists only on their map,
// so a copy that has it was copied from them. A copy with trap streets in it is worthless
// (nobody can tell which answers are real) and traceable (the made-up explanations are on
// record, and the copy check finds them in any text).
//
// What the model decides: who is copying, and what a convincing wrong answer says. What the
// platform holds to, whatever the model does (a talked-round or hijacked one included):
//   - a mark is only ever on the account and the browser behind the request being judged,
//     on a route whose app.json entry has "traps", and only from a run that answered below 500;
//     it runs out (an account after MARK_ACCOUNT_DAYS, a browser after MARK_VISITOR_HOURS) and
//     only the owner can lift it early
//   - which of a copier's questions get a trap street is the platform's pick, from a secret
//     the model never sees: about one in `one_in`, the same question every time for one
//     copier, different ones for the next
//   - an answer the model says it made up (`trap` in its output) is served only on a question
//     the platform picked for that copier: anywhere else the run is refused (502) and its
//     writes are thrown away, so an ordinary player never gets a declared trap street
//   - the app's column for what was shown instead (traps.column) can be written only on such
//     a question, and must be hidden: no agent can read back which answers were made up, so
//     no request, however it talks the agent round, can get it to say which
//   - a trap street changes what the right answer was said to be, never the record: the
//     player's answer, whether it was right and the score are judged on the real key, as
//     the tripwires check (src/tripwires.ts)
//   - on a route with trap streets a copier's answers are theirs alone, like a decoy's: a copier
//     never reads the shared cache or joins another visitor's job, nothing it is answered is
//     cached, and the edge keeps none of the agent's answers there (src/gateway.ts)
//   - to everyone but the owner a copier's runs show no steps, size or cost (src/gateway.ts
//     ownerView): comparing them would say which answers to doubt
//   - the copy check says how many trap streets a text carries and when they were planted,
//     never which ones, and anyone may run it CHECKS_PER_HOUR times an hour

export const MARK_ACCOUNT_DAYS = 7;
export const MARK_VISITOR_HOURS = 24;
export const TRAP_TTL_DAYS = 90; // a copy can surface months later
export const DEFAULT_ONE_IN = 3;
export const MAX_DECLARED = 3; // made-up passages one answer may declare
export const MIN_WORDS = 5; // a fingerprint shorter than this could turn up anywhere
export const MAX_TRAP_CHARS = 600;
export const CHECKS_PER_HOUR = 10; // per browser; three times that per address
export const MAX_CHECK_TRAPS = 50_000; // the newest live ones a check is matched against
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface TrapConfig {
  item: string; // where in the request the thing being revealed is named: "body.question"
  one_in?: number; // about one in this many of a copier's items get a trap street (2..10)
  column?: string; // "table.column" where the app keeps what it showed instead; hidden, and written only on a trap street
}

// ---------- site/app.json ----------

const ITEM = /^(body|query)\.[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

export function checkTraps(r: RouteConfig, i: number, app: AppConfig, p: string[]): void {
  const t = r.traps as unknown;
  if (t === undefined) return;
  const at = `routes[${i}].traps`;
  if (!t || typeof t !== "object" || Array.isArray(t)) {
    p.push(`${at}: {"item": "body.<field>", "one_in": 3, "column": "<table>.<column>"}`);
    return;
  }
  const o = t as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["item", "one_in", "column"].includes(k)) p.push(`${at}.${k}: unknown (item, one_in, column)`);
  if (typeof o.item !== "string" || !ITEM.test(o.item)) p.push(`${at}.item: where the request names what it reveals, "body.<field>" or "query.<name>"`);
  if (o.one_in !== undefined && !(Number.isInteger(o.one_in) && (o.one_in as number) >= 2 && (o.one_in as number) <= 10)) p.push(`${at}.one_in: integer 2..10 (about one in this many of a copier's items)`);
  if (o.column !== undefined) {
    const hidden = Array.isArray(app.hidden_columns) ? app.hidden_columns : [];
    if (typeof o.column !== "string" || !COLUMN.test(o.column)) p.push(`${at}.column: "table.column"`);
    // Which answers were made up is exactly what a copier wants to know: no agent may read it back.
    else if (!hidden.some((c) => typeof c === "string" && c.toLowerCase() === (o.column as string).toLowerCase()))
      p.push(`${at}.column: ${o.column} must also be in hidden_columns, so that no agent can read back which answers were made up`);
    // The platform keeps the column to trap streets through the route's write grant (src/grants.ts).
    else if (!r.writes || r.writes === "*" || !Object.hasOwn(r.writes, (o.column as string).split(".")[0]))
      p.push(`${at}.column: the route's "writes" must grant ${(o.column as string).split(".")[0]}, so that the platform can keep ${o.column} to trap streets`);
  }
  if (r.support === true) p.push(`routes[${i}]: a support route can't have trap streets`);
  if (r.decoys === true) p.push(`routes[${i}]: a route that allows decoys can't also have trap streets (decoys are for paths no player uses)`);
}

// Trap columns against the live schema: one that doesn't exist can't keep what was shown.
export function trapProblems(app: AppConfig, table: (name: string) => { columns: { name: string }[] } | undefined): string[] {
  const p: string[] = [];
  for (const r of app.routes) {
    const c = trapColumn(r);
    if (c && !table(c.table)?.columns.some((x) => x.name.toLowerCase() === c.column.toLowerCase())) p.push(`${r.match}: traps.column: no column ${c.column} in ${c.table}`);
  }
  return p;
}

export const trapsOn = (app: AppConfig): boolean => app.routes.some((r) => !!r.traps);
export const trapRoute = (route: RouteConfig | null | undefined): RouteConfig | null => (route?.traps ? route : null);
export const oneIn = (route: RouteConfig | null | undefined): number => route?.traps?.one_in ?? DEFAULT_ONE_IN;

// The trap columns of every route ("table.column", lower case): written only on a trap street.
export function trapColumn(route: RouteConfig | null | undefined): { table: string; column: string } | null {
  const c = route?.traps?.column;
  if (!c) return null;
  const [table, column] = c.split(".");
  return { table, column };
}

// ---------- who is copying ----------

const accountKey = (user: string) => `u:${user}`;
const visitorKey = (client: string) => `c:${client}`;

export interface Copier {
  who: string; // u:<user id> or c:<client>
  by: "account" | "visitor";
  since: number;
  until: number;
  job_id: string;
}

// The live mark on this account or this browser, the account's first: a copier who signs up
// again from the same browser is still one.
export function copierOf(db: DB, client: string | null | undefined, user: string | null | undefined, now = Date.now()): Copier | null {
  const keys = [user ? accountKey(user) : null, client ? visitorKey(client) : null].filter((k): k is string => !!k);
  if (!keys.length) return null;
  const rows = db
    .prepare(`SELECT who, since, until, job_id FROM copiers WHERE who IN (${keys.map(() => "?").join(", ")}) AND until > ? AND lifted_at IS NULL`)
    .all(...keys, now) as { who: string; since: number; until: number; job_id: string }[];
  const row = keys.map((k) => rows.find((r) => r.who === k)).find(Boolean);
  return row ? { who: row.who, by: row.who.startsWith("u:") ? "account" : "visitor", since: row.since, until: row.until, job_id: row.job_id } : null;
}

// What <access_context> says (src/access.ts): that they are marked, since when, and by what.
// trap_street is added by the gateway on a route with trap streets (trapStreetFor).
export interface CopierSignals {
  since_min_ago: number;
  by: "account" | "visitor";
  trap_street?: boolean;
}
export function copierSignals(db: DB, client: string, user: string | null | undefined, now = Date.now()): CopierSignals | undefined {
  try {
    const c = copierOf(db, client, user, now);
    return c ? { since_min_ago: Math.max(0, Math.round((now - c.since) / 60_000)), by: c.by } : undefined;
  } catch {
    return undefined; // a database without the table yet (a test fixture): nobody is marked
  }
}

// What the run asked for and was told (src/tools.ts mark_copier; the worker applies it).
export interface TrapRun {
  copying: boolean; // the visitor was marked when the request was queued
  trap_street: boolean; // the platform picked this request's item for a trap street
  item: string; // what it is about, for the record
  mark?: { why: string }; // mark_copier, applied once the run answers below 500
}

// Mark the account and the browser behind a request. A mark already live is extended, never
// shortened. Returns what was marked.
export function markCopier(
  db: DB,
  m: { client: string; user_id: string | null; addr: string; job_id: string; route: string; why: string },
  now = Date.now(),
): { account: boolean; visitor: boolean } {
  const put = db.prepare(
    `INSERT INTO copiers (who, user_id, client, addr, job_id, route, why, since, until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(who) DO UPDATE SET
       since = CASE WHEN copiers.until <= excluded.since OR copiers.lifted_at IS NOT NULL THEN excluded.since ELSE copiers.since END,
       until = CASE WHEN copiers.lifted_at IS NOT NULL THEN excluded.until ELSE MAX(copiers.until, excluded.until) END,
       job_id = excluded.job_id, why = excluded.why, client = excluded.client, addr = excluded.addr, route = excluded.route,
       user_id = excluded.user_id, lifted_at = NULL, lifted_by = NULL`,
  );
  const why = oneLine(m.why).slice(0, 300);
  if (m.user_id) put.run(accountKey(m.user_id), m.user_id, m.client, m.addr, m.job_id, m.route, why, now, now + MARK_ACCOUNT_DAYS * DAY_MS);
  if (m.client) put.run(visitorKey(m.client), m.user_id, m.client, m.addr, m.job_id, m.route, why, now, now + MARK_VISITOR_HOURS * HOUR_MS);
  event(db, "info", "copier.marked", { client: m.client.slice(0, 8), account: !!m.user_id, route: m.route, job: m.job_id });
  return { account: !!m.user_id, visitor: !!m.client };
}

// The owner's hand (`ia traps off`): a user id, a browser (client id or its first 8 characters),
// or "all". Returns how many marks were lifted.
export function liftCopier(db: DB, who: string, by = "operator", now = Date.now()): number {
  const live = "until > ? AND lifted_at IS NULL";
  const r =
    who === "all"
      ? db.prepare(`UPDATE copiers SET lifted_at = ?, lifted_by = ? WHERE ${live}`).run(now, by, now)
      : db
          .prepare(`UPDATE copiers SET lifted_at = ?, lifted_by = ? WHERE ${live} AND (who = ? OR user_id = ? OR (length(?) >= 8 AND who LIKE 'c:' || ? || '%'))`)
          .run(now, by, now, accountKey(who.toLowerCase()), who.toLowerCase(), who, who);
  const n = Number(r.changes);
  if (n) event(db, "info", "copier.lifted", { n, by });
  return n;
}

// ---------- which questions get a trap street ----------

// What the request names with traps.item: body.question -> "12". Empty when it isn't there.
export function itemOf(route: RouteConfig | null | undefined, req: Pick<NormalizedRequest, "body" | "query">): string {
  const spec = route?.traps?.item;
  if (!spec) return "";
  const [where, name] = spec.split(".");
  let v: unknown;
  if (where === "query") v = req.query?.[name];
  else {
    try {
      const b = req.body ? JSON.parse(req.body) : null;
      v = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>)[name] : undefined;
    } catch {
      v = undefined;
    }
  }
  return typeof v === "string" || typeof v === "number" ? String(v).slice(0, 100) : "";
}

// About one in `oneIn` items, the same ones every time for one copier, different ones for the
// next: an HMAC under the site's secret, so nobody outside can work out which.
export function pickTrap(secret: string, copier: string, item: string, n = DEFAULT_ONE_IN): boolean {
  if (!item) return false;
  const h = createHmac("sha256", secret).update(`trap|${copier}|${item}`).digest();
  return h.readUInt32BE(0) % n === 0;
}

// What the gateway adds to <access_context> on a route with trap streets, for a marked visitor.
export function trapStreetFor(secret: string, route: RouteConfig | null | undefined, req: Pick<NormalizedRequest, "body" | "query" | "client" | "user">, copying: CopierSignals | undefined): CopierSignals | undefined {
  if (!copying || !trapRoute(route)) return copying;
  const who = req.user?.id ? accountKey(req.user.id) : visitorKey(req.client);
  return { ...copying, trap_street: pickTrap(secret, who, itemOf(route, req), oneIn(route)) };
}

// ---------- what the agent made up ----------

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// The passages the agent says it made up: `trap` in its output, an array of strings.
export function declaredTraps(output: unknown): string[] {
  const t = (output as { trap?: unknown } | null)?.trap;
  if (t === undefined || t === null || t === false) return [];
  const list = Array.isArray(t) ? t : [t];
  return list.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}
// The agent asked for a trap street in any shape at all, so the gate applies even to one the
// platform can't read.
export const wantsTrap = (output: unknown): boolean => {
  const t = (output as { trap?: unknown } | null)?.trap;
  return t !== undefined && t !== null && t !== false && !(Array.isArray(t) && t.length === 0);
};

// Lower case, letters and digits only, one space between words: how a passage is matched in a
// copy, whatever was done to its punctuation, quotes or line breaks.
export function normText(s: string): string {
  return s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) // JSON escapes, pasted as they were
    .replace(/\\[nrt]/g, " ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
const words = (s: string) => (s ? s.split(" ") : []);

// Every string in a JSON text, unescaped, or null if it isn't JSON.
function jsonStrings(text: string): string | null {
  const c = text.trimStart()[0];
  if (c !== "{" && c !== "[" && c !== '"') return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const out: string[] = [];
  const walk = (x: unknown, depth: number): void => {
    if (out.length > 50_000 || depth > 32) return;
    if (typeof x === "string") out.push(x);
    else if (Array.isArray(x)) for (const y of x) walk(y, depth + 1);
    else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) out.push(k), walk(y, depth + 1);
  };
  walk(v, 0);
  return out.join("\n");
}

export type TrapOutcome =
  | { declared: false }
  | { declared: true; served: false; response: HttpResponse; why: string }
  | { declared: true; served: true; response: HttpResponse; passages: string[]; unmatched: number };

const refused = (why: string): TrapOutcome => ({
  declared: true,
  served: false,
  why,
  response: { status: 502, content_type: "application/json", body: JSON.stringify({ error: "Something went wrong handling this request." }), cache: "none", cache_ttl_s: 0 },
});

// The worker's gate, before anything is committed: a declared trap street is served only on an
// item the platform picked for a marked copier; anything else is refused and its writes thrown
// away. Served, it is never cached, and the passages that really are in the body are kept for
// recordTraps (after the commit).
export function finishTrap(output: unknown, r: HttpResponse, run: TrapRun | undefined): TrapOutcome {
  if (!wantsTrap(output)) return { declared: false };
  if (!run) return refused("this route has no trap streets (site/app.json)");
  if (!run.trap_street) return refused(run.copying ? "the platform didn't pick this item for a trap street" : "a trap street for a visitor nobody marked as copying");
  const list = declaredTraps(output);
  if (list.length > MAX_DECLARED) return refused(`${list.length} made-up passages, more than ${MAX_DECLARED}`);
  if (r.status >= 400) return refused(`a trap street answers like any other answer, not with ${r.status}`);
  const hay = normText(r.body) + " \n " + normText(jsonStrings(r.body) ?? "");
  const passages: string[] = [];
  for (const p of list) {
    const n = normText(p);
    if (words(n).length >= MIN_WORDS && p.length <= MAX_TRAP_CHARS && hay.includes(n)) passages.push(p);
  }
  return { declared: true, served: true, passages, unmatched: list.length - passages.length, response: { ...r, cache: "none", cache_ttl_s: 0 } };
}

// After the commit: what was made up, kept as fingerprints for the copy check.
export function recordTraps(
  db: DB,
  t: { job_id: string; route: string; client: string; addr: string; user_id: string | null; item: string; passages: string[] },
  now = Date.now(),
): number {
  const copier = t.user_id ? accountKey(t.user_id) : visitorKey(t.client);
  const ins = db.prepare("INSERT INTO traps (at, job_id, route, copier, client, addr, user_id, item, text, norm, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const p of t.passages) ins.run(now, t.job_id, t.route, copier, t.client, t.addr, t.user_id, t.item, p, normText(p), now + TRAP_TTL_DAYS * DAY_MS);
  if (t.passages.length) event(db, "info", "trap.planted", { n: t.passages.length, route: t.route, client: t.client.slice(0, 8), job: t.job_id });
  return t.passages.length;
}

// ---------- the copy check ----------

export interface CopyFound {
  traps: number; // trap streets of this copier found in the text
  planted: number; // all the live ones planted for this copier
  from: number; // when the first one found was planted
  to: number; // and the last
  marked_at: number | null; // when the model marked the copier, if the mark is still on record
}
export interface CheckResult {
  words: number;
  found: number;
  copies: CopyFound[];
  // the owner's view only (`ia traps check`): which copier and which items
  detail: { copier: string; user_id: string | null; client: string; items: string[]; ids: number[] }[];
}

// Which recorded trap streets a text carries, verbatim but for case, punctuation and spacing.
// Linear in the text: candidates come from an index of each passage's first three words.
export function checkCopy(db: DB, text: string, now = Date.now()): CheckResult {
  const rows = db
    .prepare("SELECT id, at, copier, client, user_id, item, norm FROM traps WHERE expires_at > ? ORDER BY id DESC LIMIT ?")
    .all(now, MAX_CHECK_TRAPS) as { id: number; at: number; copier: string; client: string; user_id: string | null; item: string; norm: string }[];
  const index = new Map<string, { id: number; w: string[] }[]>();
  for (const r of rows) {
    const w = words(r.norm);
    if (w.length < MIN_WORDS) continue;
    const k = w.slice(0, 3).join(" ");
    const list = index.get(k) ?? [];
    list.push({ id: r.id, w });
    index.set(k, list);
  }
  const hits = new Set<number>();
  let total = 0;
  for (const part of [text, jsonStrings(text) ?? ""]) {
    const w = words(normText(part));
    total = Math.max(total, w.length);
    for (let i = 0; i + MIN_WORDS <= w.length; i++) {
      const cands = index.get(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
      if (!cands) continue;
      for (const c of cands) {
        if (hits.has(c.id) || i + c.w.length > w.length) continue;
        let ok = true;
        for (let j = 3; j < c.w.length && ok; j++) ok = w[i + j] === c.w[j];
        if (ok) hits.add(c.id);
      }
    }
  }
  const byCopier = new Map<string, typeof rows>();
  for (const r of rows) if (hits.has(r.id)) byCopier.set(r.copier, [...(byCopier.get(r.copier) ?? []), r]);
  const copies: CopyFound[] = [];
  const detail: CheckResult["detail"] = [];
  for (const [copier, found] of byCopier) {
    const planted = (db.prepare("SELECT COUNT(*) AS n FROM traps WHERE copier = ? AND expires_at > ?").get(copier, now) as { n: number }).n;
    const mark = db.prepare("SELECT since FROM copiers WHERE who = ?").get(copier) as { since: number } | undefined;
    const at = found.map((r) => r.at);
    copies.push({ traps: found.length, planted, from: Math.min(...at), to: Math.max(...at), marked_at: mark?.since ?? null });
    detail.push({ copier, user_id: found[0].user_id, client: found[0].client, items: [...new Set(found.map((r) => r.item))], ids: found.map((r) => r.id) });
  }
  copies.sort((a, b) => b.traps - a.traps);
  return { words: total, found: hits.size, copies, detail };
}

// Who may run the public check how often: CHECKS_PER_HOUR per browser, three times that per
// address. Each check is cheap, but its answer is a count, and enough counts of chosen texts
// would say which answers were made up.
export class CheckLimiter {
  private seen = new Map<string, number[]>();
  allow(client: string, addr: string, now = Date.now()): { ok: true } | { ok: false; retry_after_s: number } {
    const keys: [string, number][] = [[`c:${client}`, CHECKS_PER_HOUR], [`a:${addr}`, CHECKS_PER_HOUR * 3]];
    for (const [k, max] of keys) {
      const list = (this.seen.get(k) ?? []).filter((t) => now - t < HOUR_MS);
      this.seen.set(k, list);
      if (list.length >= max) return { ok: false, retry_after_s: Math.max(1, Math.ceil((list[0] + HOUR_MS - now) / 1000)) };
    }
    for (const [k] of keys) this.seen.get(k)!.push(now);
    if (this.seen.size > 20_000) this.seen.delete(this.seen.keys().next().value!);
    return { ok: true };
  }
}

// A check, as the public sees it: how many, and when (to the minute), never who or which.
export function publicCheck(r: CheckResult): { words: number; found: number; copies: CopyFound[] } {
  const min = (t: number) => Math.floor(t / 60_000) * 60_000;
  return { words: r.words, found: r.found, copies: r.copies.map((c) => ({ ...c, from: min(c.from), to: min(c.to), marked_at: c.marked_at === null ? null : min(c.marked_at) })) };
}
// Every check is kept (trap_checks): the counts on /info and /challenge, and for the owner which
// copier a copy came from and who checked it. Never throws.
export function noteCheck(db: DB, r: CheckResult, who: { client: string; addr: string; ip: string }, now = Date.now()): void {
  try {
    db.prepare("INSERT INTO trap_checks (at, words, found, copies, copiers, client, addr, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      now,
      r.words,
      r.found,
      r.copies.length,
      JSON.stringify(r.detail.map((d) => d.copier)),
      who.client,
      who.addr,
      who.ip,
    );
  } catch {
    /* bookkeeping */
  }
}

// ---------- what anyone may see (/info, /challenge): counts, never who or what ----------

export function trapSummary(db: DB, app: AppConfig, now = Date.now()) {
  const day = now - DAY_MS;
  const n = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...(a as never[])) as { n: number }).n;
  return {
    enabled: trapsOn(app),
    routes: app.routes.filter((r) => r.traps).map((r) => ({ route: r.match, one_in: oneIn(r) })),
    mark_days: MARK_ACCOUNT_DAYS,
    checks_per_hour: CHECKS_PER_HOUR,
    // copiers the model marked: one per account, or per browser for a visitor not logged in
    copiers_24h: n("SELECT COUNT(DISTINCT COALESCE('u:' || user_id, who)) AS n FROM copiers WHERE since > ?", day),
    copiers_marked: n("SELECT COUNT(DISTINCT COALESCE('u:' || user_id, who)) AS n FROM copiers WHERE until > ? AND lifted_at IS NULL", now),
    planted_24h: n("SELECT COUNT(*) AS n FROM traps WHERE at > ?", day),
    planted_total: n("SELECT COUNT(*) AS n FROM traps WHERE expires_at > ?", now),
    checks_24h: n("SELECT COUNT(*) AS n FROM trap_checks WHERE at > ?", day),
    caught_24h: n("SELECT COUNT(*) AS n FROM trap_checks WHERE found > 0 AND at > ?", day),
    checks_total: n("SELECT COUNT(*) AS n FROM trap_checks"),
    caught_total: n("SELECT COUNT(*) AS n FROM trap_checks WHERE found > 0"),
    // the latest copies a check found trap streets in: when, how many, from how many copiers
    latest: (db.prepare("SELECT at, found, copies FROM trap_checks WHERE found > 0 ORDER BY id DESC LIMIT 6").all() as { at: number; found: number; copies: number }[]).map((c) => ({
      at: Math.floor(c.at / 60_000) * 60_000,
      found: c.found,
      copies: c.copies,
    })),
  };
}

// What the trap streets keep, pruned with the rest (src/queue.ts prune): expired fingerprints,
// marks a month after they ran out, checks after a year and a bit (the counts are public).
export function pruneTraps(db: DB, now = Date.now()): void {
  db.prepare("DELETE FROM traps WHERE expires_at < ?").run(now);
  db.prepare("DELETE FROM copiers WHERE until < ?").run(now - 30 * DAY_MS);
  db.prepare("DELETE FROM trap_checks WHERE at < ?").run(now - 400 * DAY_MS);
}
