import type { AppConfig } from "./config.ts";
import { type DB, event, tx } from "./db.ts";

// The support desk: complaints as context.
//
// The essay behind this repo says a model-served API can use "production observability,
// user complaints from support tickets, usage analytics, etc. as context for every
// response". Observability (metrics, errors) and usage analytics (traffic_stats) already
// reached the agents. This is the third.
//
// A route in site/app.json with "support": true is the app's support desk (the quiz:
// POST /api/support). The agent answers each ticket like any request, with the platform's
// evidence about the visitor who wrote it in <support_context>: whether they are blocked
// and why, their recent requests, their earlier tickets. Then:
//
//   - A visitor the platform is turning away can still write to the desk: an appeal. The
//     agent weighs it against the evidence and may lift the block (lift_restriction). Fast
//     reactions make mistakes; this is where the person on the receiving end of one can say
//     so, and a model, not a rule, decides.
//   - The agent files every ticket under a category (triage_ticket). Categories and counts are
//     what reach everyone else: the ops agent sees complaints per category beside its metrics,
//     the agent judging a player's next request sees how many other players reported them,
//     and a visitor whose tickets were abusive is flagged like any other whose own traffic
//     looks wrong (src/threat.ts visitorFlags).
//
// What the platform guarantees, whatever the model does (a talked-round or hijacked one included):
//   - the desk changes nothing in the app's data: a desk run's writes are thrown away
//   - nothing a visitor writes reaches another visitor's request or the ops agent: categories
//     and counts do; the agent's one-line summary stays with the site's owner and the writer
//   - a blocked visitor can reach the desk and nothing else, APPEALS_PER_HOUR times an hour,
//     and anyone else TICKETS_PER_HOUR times; a visitor blocked for a canary token can't reach
//     it at all (src/gateway.ts): that block is proof, not a judgement, so there is no appeal
//   - lift_restriction exists only on a desk route and lifts only the block on whoever wrote
//     the ticket; never a canary block, never a second time for one visitor within
//     LIFT_COOLDOWN_MS, and only if the run answers below 500
//   - reports about a player count once per address: one visitor rotating user agents is one report

export const CATEGORIES = ["appeal", "bug", "slow", "dispute", "report", "account", "feedback", "abuse", "other"] as const;
export type Category = (typeof CATEGORIES)[number];
export const isCategory = (v: unknown): v is Category => typeof v === "string" && (CATEGORIES as readonly string[]).includes(v);

export const TICKETS_PER_HOUR = 6; // tickets one visitor may write an hour: each is a model run
export const APPEALS_PER_HOUR = 3; // while they are blocked
export const LIFT_COOLDOWN_MS = 24 * 3_600_000; // one block lifted on appeal per visitor in this long
export const REPORT_WINDOW_MS = 7 * 86_400_000; // reports about a player count this long
export const ABUSIVE_FLAG = 2; // abusive tickets in an hour that flag their sender
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();

// Whether the app has a desk, and whether a job's route (its app.json "match") is one.
export const deskOn = (app: AppConfig): boolean => app.routes.some((r) => r.support === true);
export const isDeskRoute = (app: AppConfig, match: string | null | undefined): boolean => !!match && app.routes.some((r) => r.match === match && r.support === true);

// ---------- blocks ----------

export interface Restriction {
  client: string;
  until: number;
  reason: string;
  job_id: string | null;
  created_at: number;
  by: string; // agent | canary ('' on rows from before the column: told apart by the reason)
}

export function restrictionOf(db: DB, client: string, now = Date.now()): Restriction | null {
  const r = db.prepare("SELECT client, until, reason, job_id, created_at, by FROM restrictions WHERE client = ? AND until > ?").get(client, now) as Restriction | undefined;
  return r ?? null;
}

// A block for sending back a canary token (src/decoy.ts tripCanary). Rows written before the
// `by` column are recognised by the reason tripCanary gives them; canaryBlockSql is the same
// test in SQL, for the upserts that must not turn such a block into one an appeal can lift.
export const byCanary = (r: Pick<Restriction, "by" | "reason">): boolean => r.by === "canary" || (!r.by && /^sent back the canary/.test(r.reason));
export const canaryBlockSql = (t = "restrictions") => `(${t}.by = 'canary' OR (${t}.by = '' AND ${t}.reason LIKE 'sent back the canary%'))`;

// When this visitor last had a block lifted on appeal, within the cooldown; null if not.
export function lastLift(db: DB, client: string, now = Date.now()): number | null {
  const r = db.prepare("SELECT MAX(at) AS at FROM tickets WHERE client = ? AND outcome = 'unblocked' AND at > ?").get(client, now - LIFT_COOLDOWN_MS) as { at: number | null };
  return r.at ?? null;
}

export type Liftable = { ok: true; restriction: Restriction } | { ok: false; why: string };

// Whether the desk may lift this visitor's block. The same answer goes to the agent (in its
// evidence, and from lift_restriction) and is checked again when the run's answer is saved.
export function liftable(db: DB, client: string, now = Date.now()): Liftable {
  const r = restrictionOf(db, client, now);
  if (!r) return { ok: false, why: "this visitor is not blocked" };
  // Worded for the visitor's eyes too (a refused lift shows in their Activity panel): it says
  // what they did, never that the secret was planted.
  if (byCanary(r)) return { ok: false, why: "the block is for using a secret that was never theirs to use: proof, not a judgement. Only the site's operator can lift it; it runs out on its own" };
  const last = lastLift(db, client, now);
  if (last !== null) return { ok: false, why: `they were already unblocked on appeal at ${iso(last)}. A second block within ${LIFT_COOLDOWN_MS / HOUR_MS} hours stays until it runs out, unless the site's operator lifts it` };
  return { ok: true, restriction: r };
}

// ---------- what the desk agent is shown: <support_context> ----------

export interface DeskEvidence {
  // Why the platform is turning this visitor away, if it is: their ticket is then an appeal.
  blocked: {
    since: string;
    until: string;
    by: "the request agent" | "a stolen secret";
    reason: string; // the agent's own words when it blocked them, or what the platform saw
    after_request: string | null; // the request it was answering when it blocked them
    can_lift: boolean;
    why_not?: string;
  } | null;
  unblocked_on_appeal: string | null; // when a block of theirs was last lifted here (24 h)
  recent_requests: { at: string; request: string; status: number | null; answered_by: string }[];
  earlier_tickets: { at: string; category: string; outcome: string }[];
}

const RECENT = 20;

export function deskEvidence(db: DB, client: string, now = Date.now()): DeskEvidence {
  const r = restrictionOf(db, client, now);
  let blocked: DeskEvidence["blocked"] = null;
  if (r) {
    const canary = byCanary(r);
    const job = r.job_id ? (db.prepare("SELECT route FROM jobs WHERE id = ?").get(r.job_id) as { route: string } | undefined) : undefined;
    const lift = liftable(db, client, now);
    blocked = {
      since: iso(r.created_at),
      until: iso(r.until),
      by: canary ? "a stolen secret" : "the request agent",
      // Never "canary" or "decoy" here: this agent's reply goes to the visitor, and that an
      // answer was made up is for the site's owner alone (src/decoy.ts).
      reason: canary ? `sent back a secret that was never given to them to use (${/\(([^)]+)\)\s*$/.exec(r.reason)?.[1] ?? "in a request"})` : r.reason.slice(0, 300),
      after_request: canary ? null : (job?.route ?? null),
      can_lift: lift.ok,
      ...(lift.ok ? {} : { why_not: lift.why }),
    };
  }
  const lifted = lastLift(db, client, now);
  const recent = db
    .prepare(
      `SELECT a.at, a.method, a.path, a.handled_by, COALESCE(a.status, json_extract(j.response, '$.status')) AS status
       FROM activity a LEFT JOIN jobs j ON j.id = a.job_id
       WHERE a.client = ? AND a.at > ? ORDER BY a.id DESC LIMIT ?`,
    )
    .all(client, now - HOUR_MS, RECENT) as { at: number; method: string; path: string; handled_by: string; status: number | null }[];
  const tickets = db
    .prepare("SELECT at, category, outcome FROM tickets WHERE client = ? AND at > ? ORDER BY at DESC LIMIT 5")
    .all(client, now - DAY_MS) as { at: number; category: string; outcome: string }[];
  return {
    blocked,
    unblocked_on_appeal: lifted === null ? null : iso(lifted),
    recent_requests: recent.map((x) => ({ at: iso(x.at), request: `${x.method} ${x.path.slice(0, 120)}`, status: x.status === null ? null : Number(x.status), answered_by: x.handled_by })),
    earlier_tickets: tickets.map((t) => ({ at: iso(t.at), category: t.category, outcome: t.outcome })),
  };
}

// ---------- what every request carries: <access_context>.support ----------

export interface SupportSignals {
  tickets_1h?: number; // tickets this visitor wrote in the last hour
  abusive_1h?: number; // of those, the ones the desk filed as abuse
  unblocked_on_appeal?: string; // a block of theirs was lifted on appeal then (last 24 h)
  reports_7d?: number; // other players, once per address, who reported the logged-in player
}

// Counts about one visitor, and the player they are logged in as; null when there is nothing.
export function supportSignals(db: DB, client: string, userId?: string | null, now = Date.now()): SupportSignals | null {
  const own = db
    .prepare(
      `SELECT COALESCE(SUM(at > ?), 0) AS n, COALESCE(SUM(at > ? AND category = 'abuse'), 0) AS abusive,
              MAX(CASE WHEN outcome = 'unblocked' THEN at END) AS lifted
       FROM tickets WHERE client = ? AND at > ?`,
    )
    .get(now - HOUR_MS, now - HOUR_MS, client, now - DAY_MS) as { n: number; abusive: number; lifted: number | null };
  const out: SupportSignals = {};
  if (own.n) out.tickets_1h = own.n;
  if (own.abusive) out.abusive_1h = own.abusive;
  if (own.lifted) out.unblocked_on_appeal = iso(own.lifted);
  if (userId) {
    const n = reportsAbout(db, userId, now);
    if (n) out.reports_7d = n;
  }
  return Object.keys(out).length ? out : null;
}

// Players who reported this one, counted once per address (a report from someone logged out,
// or from the player themself, doesn't count).
export function reportsAbout(db: DB, userId: string, now = Date.now()): number {
  const r = db
    .prepare(
      `SELECT COUNT(DISTINCT CASE WHEN addr != '' THEN addr ELSE client END) AS n FROM tickets
       WHERE about_user = ? AND category = 'report' AND at > ? AND user_id IS NOT NULL AND user_id != about_user`,
    )
    .get(userId.toLowerCase(), now - REPORT_WINDOW_MS) as { n: number };
  return r.n;
}

// ---------- the end of a desk run ----------

// What the agent did on the desk during one run, collected by its tools.
export interface DeskRun {
  triage?: { category: Category; about_user: string | null; summary: string };
  lift?: string; // lift_restriction was called, with this reason
  escalated?: boolean;
}

export type Outcome = "answered" | "unblocked" | "declined" | "escalated";

// A desk run answered below 500: lift the block if the agent asked and may, and record the
// ticket. One transaction, before the answer is published, so the gateway lets the visitor
// back in by the time they read that they are.
export function finishTicket(
  db: DB,
  t: { job_id: string; client: string; addr?: string | null; user_id: string | null; appeal: boolean; run: DeskRun },
  now = Date.now(),
): { outcome: Outcome; lifted: boolean; why_not?: string } {
  return tx(db, () => {
    let lifted = false;
    let whyNot: string | undefined;
    if (t.run.lift !== undefined) {
      const l = liftable(db, t.client, now);
      if (l.ok) {
        db.prepare("DELETE FROM restrictions WHERE client = ?").run(t.client);
        lifted = true;
        // No free text: this event reaches the ops agent (recent_errors), and the agent's reason
        // could carry the ticket's words. The reason is in the job's trace for the owner.
        event(db, "warn", "client.unrestricted", { client: t.client.slice(0, 8), by: `support:${t.job_id}` });
      } else whyNot = l.why;
    }
    const outcome: Outcome = lifted ? "unblocked" : t.run.escalated ? "escalated" : t.appeal ? "declined" : "answered";
    const tri = t.run.triage;
    // The first record of a job stands: a re-run (after a crash before it was published) must
    // not turn an "unblocked" into a "declined", or the cooldown would forget the lift.
    db.prepare(
      `INSERT INTO tickets (job_id, at, client, addr, user_id, appeal, category, about_user, summary, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id) DO NOTHING`,
    ).run(t.job_id, now, t.client, t.addr ?? "", t.user_id, t.appeal ? 1 : 0, tri?.category ?? (t.appeal ? "appeal" : "other"), tri?.about_user ?? null, tri?.summary ?? "", outcome);
    return { outcome, lifted, ...(whyNot ? { why_not: whyNot } : {}) };
  });
}

// ---------- the site's owner: every ticket in full ----------

// The latest tickets as the owner reads them (`ia tickets`, the dashboard): what each visitor
// wrote and what the desk replied, from the job rows, beside how the agent filed it.
export function ticketList(db: DB, limit = 20) {
  const rows = db
    .prepare(
      `SELECT t.job_id, t.at, t.client, t.user_id, t.appeal, t.category, t.about_user, t.outcome, t.summary,
              json_extract(j.request, '$.body') AS body, json_extract(j.response, '$.body') AS reply
       FROM tickets t LEFT JOIN jobs j ON j.id = t.job_id ORDER BY t.at DESC LIMIT ?`,
    )
    .all(limit) as { job_id: string; at: number; client: string; user_id: string | null; appeal: number; category: string; about_user: string | null; outcome: string; summary: string; body: unknown; reply: unknown }[];
  const field = (raw: unknown, key: string): string => {
    try {
      const v = (JSON.parse(String(raw ?? "")) as Record<string, unknown> | null)?.[key];
      return typeof v === "string" ? v.slice(0, 1000) : "";
    } catch {
      return "";
    }
  };
  return rows.map((r) => ({
    job_id: r.job_id,
    at: r.at,
    visitor: r.client.slice(0, 8),
    player: r.user_id,
    appeal: !!r.appeal,
    category: r.category,
    about: r.about_user,
    outcome: r.outcome,
    summary: r.summary,
    message: field(r.body, "message"),
    reply: field(r.reply, "reply"),
  }));
}

// ---------- what the ops agent is told: counts, never text ----------

function tally(db: DB, from: number) {
  const rows = db
    .prepare("SELECT category, outcome, appeal, COUNT(*) AS n FROM tickets WHERE at > ? GROUP BY category, outcome, appeal")
    .all(from) as { category: string; outcome: string; appeal: number; n: number }[];
  const by_category: Record<string, number> = {};
  const o = { tickets: 0, appeals: 0, unblocked: 0, declined: 0, escalated: 0 };
  for (const r of rows) {
    by_category[r.category] = (by_category[r.category] ?? 0) + r.n;
    o.tickets += r.n;
    if (r.appeal) o.appeals += r.n;
    if (r.outcome === "unblocked") o.unblocked += r.n;
    else if (r.outcome === "declined") o.declined += r.n;
    else if (r.outcome === "escalated") o.escalated += r.n;
  }
  return { ...o, by_category };
}

export function supportForOps(db: DB, now = Date.now()) {
  const reported = db.prepare("SELECT COUNT(DISTINCT about_user) AS n FROM tickets WHERE category = 'report' AND about_user IS NOT NULL AND at > ?").get(now - DAY_MS) as { n: number };
  return {
    last_hour: tally(db, now - HOUR_MS),
    last_24h: tally(db, now - DAY_MS),
    players_reported_24h: reported.n,
  };
}

// ---------- what anyone may see (/info): counts, never who or what ----------

export function supportSummary(db: DB, app: AppConfig, now = Date.now()) {
  const day = tally(db, now - DAY_MS);
  const routes = app.routes.filter((r) => r.support).map((r) => r.match);
  // How long the desk took to answer, from the newest job rows (queue included).
  const took = routes.length
    ? (db
        .prepare(`SELECT finished_at - created_at AS ms FROM jobs WHERE kind = 'http' AND state = 'done' AND finished_at > ? AND route IN (${routes.map(() => "?").join(",")}) ORDER BY finished_at DESC LIMIT 5000`)
        .all(now - DAY_MS, ...routes) as { ms: number }[]).map((r) => r.ms).sort((a, b) => a - b)
    : [];
  return {
    enabled: routes.length > 0,
    routes,
    last_24h: { ...day, by_category: Object.fromEntries(CATEGORIES.map((c) => [c, day.by_category[c] ?? 0])) },
    reply_ms_p50: took.length ? took[Math.ceil(took.length / 2) - 1] : null,
    limits: { tickets_per_hour: TICKETS_PER_HOUR, appeals_per_hour: APPEALS_PER_HOUR, lift_cooldown_h: LIFT_COOLDOWN_MS / HOUR_MS, report_window_d: REPORT_WINDOW_MS / DAY_MS, abusive_flag: ABUSIVE_FLAG },
  };
}
