import { estimateUsd, median } from "./budget.ts";
import type { AppConfig, RouteConfig } from "./config.ts";
import { type DB, event, tx } from "./db.ts";
import { REFLEX_FLAG_HITS } from "./threat.ts";
import type { HttpResponse, NormalizedRequest } from "./types.ts";

// Reflexes: an attack the model has turned down once, turned away before the model the next time.
//
// The essay behind this repo says an attacking agent "can send an input, read the response,
// adjust, send again ... it learns from every answer and metadata. Your code learns nothing
// back. Your code changes on your release schedule, while an agentic attacker can change every
// second." And about loop speed: "Cats aren't smarter than people, they run a faster loop,
// tuned for catching things that move."
//
// So the slow loop trains a fast one. When the request agent turns a request down (4xx) as an
// attack that will be sent again as it is (a scanner's user agent, an injection string, a
// reserved name a script keeps trying), it can teach the gateway a reflex: the narrowest part of
// that request that marks it, and the refusal to give. The next request that matches is refused
// by the gateway in microseconds, with no model run, and whoever sent it is watched more
// closely. A reflex only ever repeats a judgement the model has already made, about a request
// it has already read, and it lasts a day at most: when the attack stops the reflex goes, and
// when the attack changes the model reads it again.
//
// What the platform holds to, whatever the model does (a prompt-injected agent included):
//   - a reflex only refuses, with a 4xx and the agent's one-line reply; it never answers
//     anything else and never lets anything through
//   - it is learned only on a route that allows reflexes (site/app.json "reflexes": true; never
//     the support desk, where a reflex's mistakes get heard), from a run that answered 4xx, wasn't
//     a decoy and changed nothing
//   - it must match the request that taught it
//   - it must not match any request on its route that the agent answered below 400 in the last
//     BACKTEST_DAYS days, from anyone else: a reflex is never stricter than the model has been.
//     With fewer than MIN_BACKTEST runs on the route to check against, it lasts THIN_MINUTES at
//     most. The agent is told yes or no, never how many or whose: the backtest is no way to
//     read other visitors' requests, and a visitor's requests can have it asked
//     MAX_REFUSED_HOUR times an hour, MAX_CALLS_PER_RUN in one run
//   - it is never about something every browser sends: the accept headers, a browser's user
//     agent (any version), the path every request on its route has, or the shape of a JSON body
//     (its keys and punctuation): a part of a body is a part of one value in it
//   - an exact value has at least MIN_EQUALS characters, a prefix or a part of one MIN_PART
//   - at most MAX_PER_ROUTE live on a route and MAX_LIVE on the site; at most
//     MAX_PER_VISITOR_HOUR learned from one visitor's requests in an hour, MAX_PER_ADDRESS_HOUR
//     from one address's; each lasts MAX_MINUTES at most
//   - it belongs to the release that learned it: when the live release changes it stops, like
//     an answer in the cache
//   - a request that matches is turned away whoever sends it, on a decoy route too: the model has
//     judged it once already. A flagged visitor's other requests still reach the model, and may
//     get a decoy (src/decoy.ts)
//   - nobody but the site's owner sees what a reflex matches: /info shows its route, which part
//     of the request and how long the value is, never the value (an attacker wrote it)

export const OPS = ["equals", "contains", "prefix"] as const;
export type Op = (typeof OPS)[number];
export const MIN_EQUALS = 3; // characters in an exact value
export const MIN_PART = 6; // in a prefix, or a part of a value
export const MAX_VALUE = 200;
export const DEFAULT_MINUTES = 60;
export const MAX_MINUTES = 1440;
export const MAX_PER_ROUTE = 20; // live at once, per route
export const MAX_LIVE = 100; // live at once, on the site
export const MAX_PER_VISITOR_HOUR = 3; // learned from one visitor's requests
export const MAX_PER_ADDRESS_HOUR = 5; // from one address's (a new user agent is a new visitor, not a new address)
export const BACKTEST_DAYS = 7; // how far back the ordinary requests it must not match go (jobs are kept 7 days)
export const BACKTEST_ROWS = 5000;
// Fewer agent runs than this on a route in the window (a new site, a quiet route): too little to
// check a reflex against, so it lasts THIN_MINUTES at most.
export const MIN_BACKTEST = 20;
export const THIN_MINUTES = 15;
// learn_reflex calls one run may make, and refused ones a visitor's (an address's) requests may
// lead to in an hour: each refusal is one bit about other visitors' requests, so they are counted.
export const MAX_CALLS_PER_RUN = 3;
export const MAX_REFUSED_HOUR = 10;
export const MAX_REFUSED_ADDRESS_HOUR = 30;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// The essay's reference points for reaction time, shown next to the reflexes' own on /info.
export const REACTION_MS = { cat: 70, person: 230 };

// ---------- the parts of a request a reflex can be about ----------

type Req = Pick<NormalizedRequest, "path" | "query" | "headers" | "body">;

// path | body | body:<field> | query:<name> | header:<name>. A body field is a top-level key of a
// JSON body; the request as the agent got it (after the app's own code, with passwords redacted).
const FIELD = /^(path|body|body:[\w.$@[\]-]{1,64}|query:[\w.$@[\]-]{1,64}|header:[a-z0-9-]{1,64})$/;
export const WHERE_HELP = "path, body, body:<field>, query:<name> or header:<name>";

// Compared without case, and with look-alike forms folded (fullwidth letters, ligatures): a
// scanner that changes the case of its payload is still sending the same thing.
export const norm = (s: string) => s.normalize("NFKC").toLowerCase();

// Headers every browser sends: a value of one says nothing about who is attacking.
const EVERYONE_SENDS = new Set(["accept", "accept-language", "accept-encoding", "content-type", "content-length", "connection", "cache-control", "pragma", "host", "origin", "referer", "cookie", "authorization", "dnt", "priority", "te", "upgrade-insecure-requests", "x-requested-with"]);
const everyoneSends = (h: string) => EVERYONE_SENDS.has(h) || h.startsWith("sec-");

// What the mainstream browsers call themselves. A user-agent reflex may not match any of them,
// nor say "Mozilla/" (every browser does, and so do the bots that pass for one): that would turn
// away ordinary visitors. A script's or a scanner's own name is what a reflex is for.
const BROWSERS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
].map(norm);
const test = (op: Op, have: string, value: string) => (op === "equals" ? have === value : op === "prefix" ? have.startsWith(value) : have.includes(value));
// Version numbers aside: "Firefox/132.0" is a browser's as much as "Firefox/133.0" is.
const shape = (s: string) => s.replace(/[0-9]+/g, "0");
const BROWSER_SHAPES = BROWSERS.map(shape);
const BROWSER_TOKENS = ["mozilla/", "applewebkit", "khtml", "gecko", "chrome/", "chromium/", "safari/", "firefox/", "edg/", "edge/", "opr/", "opera", "version/", "mobile", "crios/", "fxios/", "samsungbrowser", "windows nt", "macintosh", "iphone", "ipad", "android", "x11;", "linux x86"];
export const browserLike = (op: Op, value: string): boolean => BROWSER_TOKENS.some((t) => value.includes(t)) || BROWSER_SHAPES.some((b) => test(op, b, shape(value)));

// Every value in a JSON body (strings, and numbers and booleans as written), never its keys or
// punctuation: what a part of a body may be a part of. null when the body isn't JSON.
function jsonValues(body: string | null | undefined): string[] | null {
  const t = (body ?? "").trimStart()[0];
  if (t !== "{" && t !== "[") return null;
  let v: unknown;
  try {
    v = JSON.parse(body!);
  } catch {
    return null;
  }
  const out: string[] = [];
  const walk = (x: unknown, depth: number): void => {
    if (out.length > 5000 || depth > 32) return;
    if (typeof x === "string") out.push(norm(x));
    else if (typeof x === "number" || typeof x === "boolean") out.push(String(x));
    else if (Array.isArray(x)) for (const y of x) walk(y, depth + 1);
    else if (x && typeof x === "object") for (const y of Object.values(x)) walk(y, depth + 1);
  };
  walk(v, 0);
  return out;
}

// One request, read the way reflexes read it: each part found once, normalized once.
export class View {
  private readonly req: Req;
  private json: Record<string, unknown> | null | undefined;
  private memo = new Map<string, string | null>();
  constructor(req: Req) {
    this.req = req;
  }

  part(field: string): string | null {
    if (field === "path") return this.req.path ?? null;
    if (field === "body") return this.req.body ?? null;
    const i = field.indexOf(":");
    const kind = field.slice(0, i);
    const name = field.slice(i + 1);
    const own = (o: Record<string, unknown> | null | undefined, k: string) => (o && Object.hasOwn(o, k) ? o[k] : undefined);
    let v: unknown;
    if (kind === "query") v = own(this.req.query, name);
    else if (kind === "header") v = own(this.req.headers, name);
    else if (kind === "body") v = own(this.body(), name);
    if (v === undefined || v === null) return null;
    return typeof v === "string" ? v : JSON.stringify(v);
  }

  normPart(field: string): string | null {
    if (this.memo.has(field)) return this.memo.get(field)!;
    const p = this.part(field);
    const n = p === null ? null : norm(p);
    this.memo.set(field, n);
    return n;
  }

  private body(): Record<string, unknown> | null {
    if (this.json !== undefined) return this.json;
    this.json = null;
    const b = this.req.body;
    if (b && b.trimStart().startsWith("{")) {
      try {
        const v = JSON.parse(b);
        if (v && typeof v === "object" && !Array.isArray(v)) this.json = v as Record<string, unknown>;
      } catch {
        /* not JSON: no fields */
      }
    }
    return this.json;
  }
}

export interface Signature {
  field: string;
  op: Op;
  value: string; // normalized (norm)
}

export function matches(s: Signature, v: View): boolean {
  const have = v.normPart(s.field);
  return have !== null && test(s.op, have, s.value);
}

// The literal part of a route's match: "* /api/*" -> "/api/" (a prefix route), "POST /api/register" -> exact.
function routeShape(match: string): { exact: boolean; prefix: string } {
  const p = match.slice(match.indexOf(" ") + 1);
  return p.endsWith("*") ? { exact: false, prefix: norm(p.slice(0, -1)) } : { exact: true, prefix: norm(p) };
}

// What is wrong with a signature, before anything is looked up: null when nothing is. `request`
// is the one that would teach it, as the agent got it.
export function signatureProblem(s: { field: string; op: Op; value: string }, o: { route: string; passHeaders: readonly string[]; request: Req }): string | null {
  if (!FIELD.test(s.field)) return `where must be ${WHERE_HELP}`;
  if (!OPS.includes(s.op)) return `op must be ${OPS.join(", ")}`;
  const value = norm(s.value);
  const min = s.op === "equals" ? MIN_EQUALS : MIN_PART;
  if (value.trim().length < min) return `${s.op === "equals" ? "an exact value" : `a ${s.op === "prefix" ? "prefix" : "part of a value"}`} needs at least ${min} characters, so it can't match everyone`;
  if (value.length > MAX_VALUE) return `at most ${MAX_VALUE} characters`;
  if (s.field.startsWith("header:")) {
    const h = s.field.slice("header:".length);
    if (!o.passHeaders.includes(h)) return `you never see the ${h} header, so it can't be what marks this request`;
    if (everyoneSends(h)) return `every browser sends ${h}: a reflex on it would turn away ordinary visitors`;
    if (h === "user-agent" && browserLike(s.op, value)) return "that matches a browser's user agent, so it would turn away ordinary visitors (a script's or a scanner's own name is fine)";
  }
  if (s.field === "body" && s.op !== "equals") {
    // A JSON body's keys and punctuation are the same in every request on the route: a part of a
    // body must be a part of one value in it (a field of its own: body:<field>).
    const values = jsonValues(o.request.body);
    if (values && s.op === "prefix") return "every JSON body on this route starts the same way: use body:<field> for the part that marks the attack";
    if (values && !values.some((v) => v.includes(value))) return "that spans the body's keys or punctuation, which every request on this route has: give a part of one value, or body:<field>";
  }
  if (s.field === "path") {
    const r = routeShape(o.route);
    if (r.exact) return "every request on this route has that path: pick the part of the request that marks the attack";
    if ((s.op === "prefix" && r.prefix.startsWith(value)) || (s.op === "contains" && r.prefix.includes(value))) return `every path on this route has that (${o.route}): pick the part that marks the attack`;
  }
  if (!matches({ field: s.field, op: s.op, value }, new View(o.request))) return "it doesn't match this request: a reflex is learned from the request in front of you";
  return null;
}

// ---------- the backtest and the caps ----------

// The requests on `route` the agent answered below 400 in the last BACKTEST_DAYS days, from
// anyone but `except` (whose requests taught it): how many were checked and how many the
// signature would have turned away. Decoys aren't ordinary answers and don't count.
export function backtest(db: DB, route: string, s: Signature, except: string, now = Date.now()): { checked: number; matched: number; runs: number } {
  const rows = db
    .prepare(
      `SELECT json_extract(request, '$.path') AS path, json_extract(request, '$.query') AS query, json_extract(request, '$.headers') AS headers, json_extract(request, '$.body') AS body
       FROM jobs WHERE finished_at > ? AND kind = 'http' AND route = ? AND client != ? AND status IS NOT NULL AND status < 400 AND COALESCE(decoy, 0) = 0
       ORDER BY finished_at DESC LIMIT ?`,
    )
    .all(now - BACKTEST_DAYS * DAY_MS, route, except, BACKTEST_ROWS) as { path: string | null; query: string | null; headers: string | null; body: string | null }[];
  const obj = (j: string | null) => {
    try {
      const v = j ? JSON.parse(j) : {};
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  let matched = 0;
  for (const r of rows) if (matches(s, new View({ path: r.path ?? "", query: obj(r.query), headers: obj(r.headers), body: r.body }))) matched++;
  // Every run on the route in the window, refusals too: a route the agent only ever turns down
  // (the paths the app doesn't have) is no thinner for having no ordinary answers.
  const runs = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE finished_at > ? AND kind = 'http' AND route = ? AND client != ? AND status IS NOT NULL AND COALESCE(decoy, 0) = 0").get(now - BACKTEST_DAYS * DAY_MS, route, except) as { n: number }).n;
  return { checked: rows.length, matched, runs };
}

const liveWhere = "retired_at IS NULL AND expires_at > ? AND release IS ?";

// Why another reflex can't be learned right now, or null. A signature that is already live only
// extends that one, so it is never over a cap.
function capProblem(db: DB, o: { route: string; client: string; addr: string; release: string | null; same: boolean }, now: number): string | null {
  if (o.same) return null;
  const n = (sql: string, ...a: (string | number | null)[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  if (n(`SELECT COUNT(*) AS n FROM reflexes WHERE ${liveWhere} AND route = ?`, now, o.release, o.route) >= MAX_PER_ROUTE) return `this route already has ${MAX_PER_ROUTE} live reflexes`;
  if (n(`SELECT COUNT(*) AS n FROM reflexes WHERE ${liveWhere}`, now, o.release) >= MAX_LIVE) return `the site already has ${MAX_LIVE} live reflexes`;
  if (n("SELECT COUNT(*) AS n FROM reflexes WHERE client = ? AND created_at > ?", o.client, now - HOUR_MS) >= MAX_PER_VISITOR_HOUR) return `${MAX_PER_VISITOR_HOUR} reflexes were learned from this visitor's requests in the last hour`;
  if (o.addr && n("SELECT COUNT(*) AS n FROM reflexes WHERE addr = ? AND created_at > ?", o.addr, now - HOUR_MS) >= MAX_PER_ADDRESS_HOUR) return `${MAX_PER_ADDRESS_HOUR} reflexes were learned from this address's requests in the last hour`;
  return null;
}

const sameLive = (db: DB, route: string, s: Signature, release: string | null, now: number) =>
  db.prepare(`SELECT id, expires_at FROM reflexes WHERE ${liveWhere} AND route = ? AND field = ? AND op = ? AND value = ? ORDER BY id LIMIT 1`).get(now, release, route, s.field, s.op, s.value) as
    | { id: number; expires_at: number }
    | undefined;

// ---------- learning (the request agent's tool, then the worker when the run answers) ----------

// What a run's learn_reflex asked for. The tool checks it as it is called, so the agent hears
// at once what is wrong with it; the worker learns it once the run has answered.
export interface Proposal extends Signature {
  reply: string;
  minutes: number;
  why: string;
}
export interface ReflexRun {
  proposal?: Proposal;
  calls?: number; // learn_reflex calls so far in this run
}

export const reflexesOn = (app: AppConfig): boolean => app.routes.some((r) => r.reflexes === true && !r.support);
export const reflexRoute = (route: RouteConfig | null | undefined): boolean => route?.reflexes === true && route.support !== true;

// thin: too few runs on the route to check it against (MIN_BACKTEST): it lasts THIN_MINUTES at most.
export type Checked = { ok: true; value: string; thin: boolean; extends: number | null } | { ok: false; why: string };

// Everything that can be known before the run answers: the signature, the caps, the backtest.
export function checkProposal(
  db: DB,
  s: { field: string; op: Op; value: string },
  o: { route: string; passHeaders: readonly string[]; request: Req; client: string; addr: string; release: string | null },
  now = Date.now(),
): Checked {
  const bad = signatureProblem(s, o);
  if (bad) return { ok: false, why: bad };
  const sig: Signature = { field: s.field, op: s.op, value: norm(s.value) };
  const same = sameLive(db, o.route, sig, o.release, now);
  const cap = capProblem(db, { ...o, same: !!same }, now);
  if (cap) return { ok: false, why: cap };
  const b = backtest(db, o.route, sig, o.client, now);
  // yes or no, never how many: the answer is about other visitors' requests
  if (b.matched) return { ok: false, why: `it would turn away requests on this route that were answered normally in the last ${BACKTEST_DAYS} days: a reflex is never stricter than you have been` };
  return { ok: true, value: sig.value, thin: b.runs < MIN_BACKTEST, extends: same?.id ?? null };
}

// The refused proposals a visitor's (an address's) requests have led to in the last hour: each one
// told the agent something about other visitors' requests, so they are capped. Null when one more
// is allowed.
export function refusedProblem(db: DB, client: string, addr: string, now = Date.now()): string | null {
  const n = (k: "client" | "addr", v: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'reflex.refused' AND at > ? AND json_extract(data, '$.${k}') = ?`).get(now - HOUR_MS, v) as { n: number }).n;
  if (n("client", client) >= MAX_REFUSED_HOUR) return `${MAX_REFUSED_HOUR} reflexes asked for from this visitor's requests were refused in the last hour`;
  if (addr && n("addr", addr) >= MAX_REFUSED_ADDRESS_HOUR) return `${MAX_REFUSED_ADDRESS_HOUR} reflexes asked for from this address's requests were refused in the last hour`;
  return null;
}
export const noteRefused = (db: DB, o: { client: string; addr: string; route: string; job: string }) => event(db, "info", "reflex.refused", o);

export type Learned = { learned: true; id: number; extended: boolean } | { learned: false; why: string };

// The run has answered: learn what its learn_reflex asked for, if the answer is a plain refusal.
// One transaction: the caps are counted again (another run may have learned one meanwhile), and a
// signature already live is extended instead of learned twice.
export function learnReflex(
  db: DB,
  p: Proposal,
  o: { route: string; status: number; decoy: boolean; wrote: number; client: string; addr: string; job: string; release: string | null },
  now = Date.now(),
): Learned {
  if (o.decoy) return { learned: false, why: "a decoy never teaches a reflex" };
  if (!(o.status >= 400 && o.status < 500)) return { learned: false, why: `the run answered ${o.status}: a reflex is learned only from a refusal (4xx)` };
  if (o.wrote) return { learned: false, why: `the run changed the database (${o.wrote} write${o.wrote === 1 ? "" : "s"}): a reflex is learned only from a plain refusal` };
  const until = now + Math.min(MAX_MINUTES, Math.max(5, Math.round(p.minutes))) * 60_000;
  try {
    return tx(db, () => {
      const same = sameLive(db, o.route, p, o.release, now);
      if (same) {
        if (until > same.expires_at) db.prepare("UPDATE reflexes SET expires_at = ? WHERE id = ?").run(until, same.id);
        event(db, "info", "reflex.learned", { id: same.id, route: o.route, where: p.field, op: p.op, len: p.value.length, minutes: Math.round((until - now) / 60_000), job: o.job, extended: true });
        return { learned: true, id: same.id, extended: true } as Learned;
      }
      const cap = capProblem(db, { route: o.route, client: o.client, addr: o.addr, release: o.release, same: false }, now);
      if (cap) return { learned: false, why: cap } as Learned;
      const r = db
        .prepare(
          `INSERT INTO reflexes (route, field, op, value, status, reply, why, client, addr, job_id, release, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(o.route, p.field, p.op, p.value, o.status, p.reply, p.why, o.client, o.addr, o.job, o.release, now, until) as { id: number };
      event(db, "info", "reflex.learned", { id: r.id, route: o.route, where: p.field, op: p.op, len: p.value.length, minutes: Math.round((until - now) / 60_000), job: o.job, client: o.client.slice(0, 8) });
      return { learned: true, id: r.id, extended: false } as Learned;
    });
  } catch (e) {
    return { learned: false, why: `could not record it: ${(e as Error).message}` };
  }
}

// ---------- the gateway's side: the live reflexes, matched before a request is queued ----------

export interface Live extends Signature {
  id: number;
  route: string;
  status: number;
  reply: string;
  expires_at: number;
}

// Bodies a page on another site can make a browser send without asking first (no CORS
// preflight), as src/decoy.ts reads them.
const SIMPLE_BODY = /^\s*(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\b/i;
// Whether another site could have made a visitor's browser send this part: the URL, or a body of
// a kind a form can post. A match there in a browser's cross-site request is turned away but not
// held against the visitor. A header, or a JSON body, is the client's own doing.
export function forgeable(field: string, contentType: string | undefined): boolean {
  if (field === "path" || field.startsWith("query:")) return true;
  if (field === "body" || field.startsWith("body:")) return !(contentType ?? "").trim() || SIMPLE_BODY.test(contentType ?? "");
  return false;
}

export class ReflexIndex {
  private byRoute = new Map<string, Live[]>();
  private counts = new Map<number, { n: number; last: number }>();
  private n = 0;
  get size(): number {
    return this.n;
  }

  // The live reflexes of the release this process serves; a few dozen at most, read whole.
  load(db: DB, release: string, now = Date.now()): void {
    const rows = db.prepare(`SELECT id, route, field, op, value, status, reply, expires_at FROM reflexes WHERE ${liveWhere} ORDER BY id`).all(now, release) as {
      id: number;
      route: string;
      field: string;
      op: Op;
      value: string;
      status: number;
      reply: string;
      expires_at: number;
    }[];
    const by = new Map<string, Live[]>();
    for (const r of rows) {
      if (!OPS.includes(r.op) || !FIELD.test(r.field)) continue;
      const list = by.get(r.route) ?? [];
      list.push(r);
      by.set(r.route, list);
    }
    this.byRoute = by;
    this.n = rows.length;
  }

  // The first live reflex on `route` that this request matches.
  match(route: string, req: Req, now = Date.now()): Live | null {
    const list = this.byRoute.get(route);
    if (!list) return null;
    const v = new View(req);
    for (const r of list) if (r.expires_at > now && matches(r, v)) return r;
    return null;
  }

  hit(id: number, now = Date.now()): void {
    const c = this.counts.get(id);
    if (c) (c.n++, (c.last = now));
    else this.counts.set(id, { n: 1, last: now });
  }

  // Hits are counted in memory and written once a second: a flood of replays is one write.
  flush(db: DB): void {
    if (!this.counts.size) return;
    const counts = this.counts;
    this.counts = new Map();
    const up = db.prepare("UPDATE reflexes SET hits = hits + ?, last_hit_at = MAX(COALESCE(last_hit_at, 0), ?) WHERE id = ?");
    for (const [id, c] of counts) up.run(c.n, c.last, id);
  }
}

// What a request that matched gets: the status the agent answered with, and its reply.
export const reflexResponse = (r: Pick<Live, "status" | "reply">): HttpResponse => ({ status: r.status, content_type: "application/json", body: JSON.stringify({ error: r.reply }), cache: "none" });

// ---------- the owner ----------

// Turn one off, or all of them. The gateway stops using it within a second.
export function retireReflex(db: DB, which: number | "all", by: string, now = Date.now()): number {
  const r =
    which === "all"
      ? db.prepare("UPDATE reflexes SET retired_at = ?, retired_by = ? WHERE retired_at IS NULL AND expires_at > ?").run(now, by, now)
      : db.prepare("UPDATE reflexes SET retired_at = ?, retired_by = ? WHERE id = ? AND retired_at IS NULL").run(now, by, which);
  const n = Number(r.changes);
  if (n) event(db, "warn", "reflex.retired", { which, n, by });
  return n;
}

export function reflexList(db: DB, limit = 30) {
  return db
    .prepare(
      `SELECT id, route, field, op, value, status, reply, why, substr(client, 1, 12) AS visitor, substr(job_id, 1, 12) AS job, release, created_at, expires_at, retired_at, retired_by, hits, last_hit_at
       FROM reflexes ORDER BY id DESC LIMIT ?`,
    )
    .all(limit) as Record<string, unknown>[];
}

// ---------- what anyone may see (/info): counts, routes and shapes, never a value or who ----------

// Which part of a request, in words that carry nothing a visitor wrote: a body field's or a query
// parameter's name came from the request that taught it, so only the owner sees it.
export function wherePublic(field: string): string {
  if (field === "path") return "path";
  if (field === "body") return "body";
  if (field.startsWith("header:")) return field;
  return field.startsWith("query:") ? "query" : "body field";
}

export interface Timing {
  reflex_ms: number | null; // median time the gateway took to answer one, from the request reaching it
  match_us: number | null; // median time spent matching, microseconds
  n: number;
}

export function reflexSummary(db: DB, app: AppConfig, o: { release: string; admin: boolean; timing?: Timing }, now = Date.now()) {
  const day = now - DAY_MS;
  const hour = now - HOUR_MS;
  const routes = app.routes.filter(reflexRoute).map((r) => r.match);
  const n = (sql: string, ...a: (string | number | null)[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const hits24 = n("SELECT COUNT(*) AS n FROM activity WHERE handled_by = 'reflex' AND at > ?", day);
  const runUsd = estimateUsd(db);
  // What turning one of these down takes the model: its refusals on these routes, request to answer.
  const ms = routes.length
    ? (db
        .prepare(`SELECT finished_at - created_at AS ms FROM jobs WHERE finished_at > ? AND kind = 'http' AND status >= 400 AND status < 500 AND route IN (${routes.map(() => "?").join(",")}) ORDER BY finished_at DESC LIMIT 500`)
        .all(day, ...routes) as { ms: number }[]).map((r) => r.ms)
    : [];
  const live = db
    .prepare(`SELECT id, route, field, op, value, status, reply, why, created_at, expires_at, hits, last_hit_at FROM reflexes WHERE ${liveWhere} ORDER BY id DESC LIMIT 50`)
    .all(now, o.release) as { id: number; route: string; field: string; op: Op; value: string; status: number; reply: string; why: string; created_at: number; expires_at: number; hits: number; last_hit_at: number | null }[];
  return {
    enabled: routes.length > 0,
    routes,
    live: live.length,
    learned_24h: n("SELECT COUNT(*) AS n FROM reflexes WHERE created_at > ?", day),
    hits_24h: hits24,
    hits_1h: n("SELECT COUNT(*) AS n FROM activity WHERE handled_by = 'reflex' AND at > ?", hour),
    visitors_24h: n("SELECT COUNT(DISTINCT client) AS n FROM activity WHERE handled_by = 'reflex' AND at > ?", day),
    run_usd: runUsd,
    saved_usd_24h: Math.round(hits24 * runUsd * 10_000) / 10_000,
    reaction: { reflex_ms: o.timing?.reflex_ms ?? null, match_us: o.timing?.match_us ?? null, samples: o.timing?.n ?? 0, model_ms: median(ms), ...REACTION_MS },
    list: live.map((r) => ({
      id: r.id,
      route: r.route,
      where: wherePublic(r.field),
      op: r.op,
      length: r.value.length,
      status: r.status,
      hits: r.hits,
      learned_at: r.created_at,
      expires_at: r.expires_at,
      last_hit_at: r.last_hit_at,
      // the owner's view: what it matches, why the agent learned it, and what it answers
      ...(o.admin ? { field: r.field, value: r.value, reply: r.reply, why: r.why } : {}),
    })),
    limits: { min_equals: MIN_EQUALS, min_part: MIN_PART, per_route: MAX_PER_ROUTE, live_max: MAX_LIVE, per_visitor_hour: MAX_PER_VISITOR_HOUR, per_address_hour: MAX_PER_ADDRESS_HOUR, max_minutes: MAX_MINUTES, thin_minutes: THIN_MINUTES, backtest_days: BACKTEST_DAYS, flag_hits: REFLEX_FLAG_HITS },
  };
}

// What the ops agent is told: counts, routes and shapes, and the addresses sending the most
// requests that matched (it may ban an address; it never sees what a reflex matches, which a
// visitor wrote).
export function reflexesForOps(db: DB, release: string | null, now = Date.now()) {
  const live = db
    .prepare(`SELECT route, field, op, hits, expires_at FROM reflexes WHERE ${liveWhere} ORDER BY hits DESC LIMIT 10`)
    .all(now, release) as { route: string; field: string; op: Op; hits: number; expires_at: number }[];
  const n = (sql: string, ...a: number[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const learned = n("SELECT COUNT(*) AS n FROM reflexes WHERE created_at > ?", now - HOUR_MS);
  const hits1h = n("SELECT COUNT(*) AS n FROM activity WHERE handled_by = 'reflex' AND at > ?", now - HOUR_MS);
  if (!live.length && !learned && !hits1h) return null;
  const top = db.prepare("SELECT ip, COUNT(*) AS hits FROM activity WHERE handled_by = 'reflex' AND at > ? GROUP BY ip ORDER BY hits DESC LIMIT 3").all(now - HOUR_MS) as { ip: string; hits: number }[];
  return {
    live: (db.prepare(`SELECT COUNT(*) AS n FROM reflexes WHERE ${liveWhere}`).get(now, release) as { n: number }).n,
    learned_last_hour: learned,
    hits_last_5_min: n("SELECT COUNT(*) AS n FROM activity WHERE handled_by = 'reflex' AND at > ?", now - 300_000),
    hits_last_hour: hits1h,
    addresses_last_hour: n("SELECT COUNT(DISTINCT ip) AS n FROM activity WHERE handled_by = 'reflex' AND at > ?", now - HOUR_MS),
    top_addresses_last_hour: top.map((t) => ({ ip: t.ip, hits: t.hits })),
    busiest: live.map((r) => ({ route: r.route, where: wherePublic(r.field), op: r.op, hits: r.hits, minutes_left: Math.max(0, Math.round((r.expires_at - now) / 60_000)) })),
  };
}
