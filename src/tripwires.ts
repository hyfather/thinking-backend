import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.ts";
import { type DB, event } from "./db.ts";
import { log } from "./log.ts";

// Tripwires: the app's own checks on what the agent wrote.
//
// A reader under the essay behind this repo suggested tested code in the request path, with a
// model next to it watching for attacks. This is the other way round: the model stays in the
// path, and tested code watches it. A model in the request path can be talked into things; the
// blast radius (src/grants.ts) bounds what that reaches, and inside those bounds only the
// model's judgement stands between an attacker and a false result in their favour. Often the app knows what is
// true: a quiz has its answer key, a ledger has to balance. An answer recorded as right when
// the choice isn't the key's is a model that was fooled, or slipped, and the app can tell.
//
// site/app.json "tripwires" lists those checks:
//
//   { "id": "answer_key", "title": "A wrong answer marked right", "on": "answers",
//     "sql": "SELECT a.user_id, u.username AS player FROM answers a JOIN questions q ON ...
//             WHERE a.id = ? AND a.correct = 1 AND a.choice <> q.answer" }
//
// `sql` is about one row of the table `on` (its key goes in place of every ?): any row it
// returns means that row fails the check. The platform runs it inside the transaction that
// commits an agent run's writes, for each row the run wrote to that table, before the writes
// and after them. A row that passed before and fails after is a trip: this run made it false.
// A row that already failed (older data, a check added since) is not this run's doing.
//
// A tripwire doesn't stop the write. The model judged the request, and what it wrote is
// committed; refusing it would be the code judging instead. A trip is a sensor reading, and
// it is proof rather than a guess:
//   - the visitor whose request led to it, and the account it favoured, are flagged for the
//     hour (src/threat.ts visitorFlags): one alert level up, the smaller budget, decoys allowed
//   - it counts toward the site's alert level: one trip raises it, three is an attack
//   - whichever agent judges that account next is told (<access_context> tripwires)
//   - the owner hears about it (an escalation, and the webhook), the ops agent sees it
//   - anyone can see how often each check ran and tripped, by model, on /info and /challenge:
//     what the model alone stands between, and how often it held
//
// Columns a check returns: `user_id`, the account the false row favours (who the next agent
// is told about); `player`, a name the app is happy to show in public (left out, the public
// page shows none); anything else is detail for the owner.

export interface TripwireConfig {
  id: string; // "answer_key": lower case, stable (counts are kept under it)
  title: string; // "A wrong answer marked right": what it catches, for people
  on: string; // the table whose rows it checks
  sql: string; // one SELECT about one row of `on`; every ? is that row's key
  // Which rows: "write" (default) every row the run inserts or changes; "insert" only the rows
  // it adds (a check about what is decided once, like a name at sign-up).
  when?: "insert" | "write";
}

// One row a run took from passing a check to failing it.
export interface Trip {
  tripwire: string;
  table: string;
  row: string; // the key of that row
  user_id: string | null;
  player: string | null;
  detail: Record<string, unknown>; // the check's other columns (first row), for the owner
}

// What a run's commit found: the checks that ran (one or more rows to look at, no error),
// the trips, and checks that failed to run.
export interface CheckResult {
  checked: string[];
  trips: Trip[];
  errors: { tripwire: string; error: string }[];
}

export const MAX_TRIPWIRES = 20;
const MAX_ROWS_PER_CHECK = 20; // rows of one table one run is checked on (grants bound it lower)
const HOUR_MS = 3_600_000;
export const FLAG_MS = HOUR_MS; // how long a trip counts against the visitor and the account
const ID = /^[a-z][a-z0-9_]{0,39}$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const tripwiresOn = (app: AppConfig): boolean => (app.tripwires?.length ?? 0) > 0;

// The SQL with string literals, quoted names and comments blanked out: what is left is the
// statement's own text, where a ? is a parameter and a ; ends a statement.
export function bareSql(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const close = c === "'" ? "'" : c === '"' ? '"' : c === "`" ? "`" : c === "[" ? "]" : null;
    if (close) {
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) break;
        if (sql[j] === close) {
          if (close !== "]" && sql[j + 1] === close) {
            j += 2; // '' inside a literal
            continue;
          }
          break;
        }
        j++;
      }
      out += " ".repeat(Math.min(sql.length, j + 1) - i);
      i = j + 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const j = sql.indexOf("\n", i);
      const end = j < 0 ? sql.length : j;
      out += " ".repeat(end - i);
      i = end;
    } else if (c === "/" && sql[i + 1] === "*") {
      const j = sql.indexOf("*/", i + 2);
      const end = j < 0 ? sql.length : j + 2;
      out += " ".repeat(end - i);
      i = end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// How many ? parameters the check has: each is bound to the key of the row it checks.
export function placeholders(sql: string): number {
  return (bareSql(sql).match(/\?/g) ?? []).length;
}

// site/app.json "tripwires": an optional array of checks. Whether `on` and the SQL fit the
// schema is checked when the worker loads them (tripwireProblems), where the schema is known.
export function checkTripwires(v: unknown, p: string[]): void {
  if (v === undefined) return;
  if (!Array.isArray(v)) {
    p.push("tripwires: an array of checks, each with id, title, on and sql");
    return;
  }
  if (v.length > MAX_TRIPWIRES) p.push(`tripwires: at most ${MAX_TRIPWIRES}`);
  const seen = new Set<string>();
  v.forEach((t: Record<string, unknown>, i) => {
    const at = `tripwires[${i}]`;
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      p.push(`${at}: an object with id, title, on and sql`);
      return;
    }
    const known = ["id", "title", "on", "sql", "when"];
    for (const k of Object.keys(t)) if (!known.includes(k)) p.push(`${at}.${k}: unknown setting (${known.join(", ")})`);
    if (typeof t.id !== "string" || !ID.test(t.id)) p.push(`${at}.id: lower case letters, digits and _, like "answer_key"`);
    else if (seen.has(t.id)) p.push(`${at}.id: "${t.id}" is used twice`);
    else seen.add(t.id);
    if (typeof t.title !== "string" || !t.title.trim() || t.title.length > 120) p.push(`${at}.title: what it catches, up to 120 characters`);
    if (typeof t.on !== "string" || !IDENT.test(t.on)) p.push(`${at}.on: the table whose rows it checks`);
    if (t.when !== undefined && t.when !== "insert" && t.when !== "write") p.push(`${at}.when: "insert" (rows a run adds) or "write" (rows it adds or changes, the default)`);
    if (typeof t.sql !== "string" || !t.sql.trim() || t.sql.length > 4000) {
      p.push(`${at}.sql: one SELECT, up to 4000 characters`);
      return;
    }
    const bare = bareSql(t.sql).trim().replace(/;\s*$/, "");
    if (!/^(select|with)\b/i.test(bare)) p.push(`${at}.sql: a SELECT (or WITH ... SELECT): a check reads, it never writes`);
    if (bare.includes(";")) p.push(`${at}.sql: one statement`);
    if (!bare.includes("?")) p.push(`${at}.sql: needs a ? where the key of the row it checks goes`);
    if (/[?:@$][A-Za-z0-9_]/.test(bare)) p.push(`${at}.sql: use plain ? for the row's key (no numbered or named parameters)`);
  });
}

// The checks that can run with the schema there is, and what is wrong with the rest: a table
// that doesn't exist, SQL that doesn't compile, or SQL that would write (`compile` prepares it
// under a read-only authorizer, src/store.ts, and returns an error or null). Worked out when
// the app loads: only the runnable ones go into a commit, the others are logged and skipped.
export function runnableTripwires(app: AppConfig, hasTable: (t: string) => boolean, compile: (sql: string) => string | null): { checks: TripwireConfig[]; problems: string[] } {
  const checks: TripwireConfig[] = [];
  const problems: string[] = [];
  for (const t of app.tripwires ?? []) {
    const mine: string[] = [];
    if (!hasTable(t.on)) mine.push(`tripwire "${t.id}": no table "${t.on}" it could check`);
    const e = compile(t.sql);
    if (e) mine.push(`tripwire "${t.id}": ${e}`);
    if (mine.length) problems.push(...mine);
    else checks.push(t);
  }
  return { checks, problems };
}
export const tripwireProblems = (app: AppConfig, hasTable: (t: string) => boolean, compile: (sql: string) => string | null): string[] => runnableTripwires(app, hasTable, compile).problems;

// ---------------------------------------------------------------- one commit (src/store.ts)

// The rows of each checked table a run's writes touch (only the ones it inserts, for a check
// `when: "insert"`). Deleted rows aren't checked: a check is about a row that is there.
export function targetsOf(checks: TripwireConfig[], writes: { op: string; table: string; id: unknown }[]): { check: TripwireConfig; key: unknown }[] {
  const out: { check: TripwireConfig; key: unknown }[] = [];
  for (const check of checks) {
    const keys = new Map<string, unknown>();
    for (const w of writes) {
      if (w.op === "delete" || w.table !== check.on || (check.when === "insert" && w.op !== "insert")) continue;
      if (keys.size >= MAX_ROWS_PER_CHECK) break;
      if (!keys.has(String(w.id))) keys.set(String(w.id), w.id);
    }
    for (const key of keys.values()) out.push({ check, key });
  }
  return out;
}

// What a check returns for one row, read on the connection that is committing (it sees the
// run's writes once they are applied). Null when the check couldn't run.
export function runCheck(db: DatabaseSync, check: TripwireConfig, key: unknown, errors: CheckResult["errors"]): Record<string, unknown>[] | null {
  try {
    const n = placeholders(check.sql);
    const k = typeof key === "boolean" ? Number(key) : key;
    const rows: Record<string, unknown>[] = [];
    for (const r of db.prepare(check.sql).iterate(...(Array(n).fill(k) as never[]))) {
      rows.push({ ...(r as Record<string, unknown>) });
      if (rows.length >= 3) break;
    }
    return rows;
  } catch (e) {
    if (!errors.some((x) => x.tripwire === check.id)) errors.push({ tripwire: check.id, error: (e as Error).message.slice(0, 300) });
    return null;
  }
}

// Before and after the writes: the trips are the rows that went from passing to failing.
export function compare(
  targets: { check: TripwireConfig; key: unknown }[],
  before: (Record<string, unknown>[] | null)[],
  after: (Record<string, unknown>[] | null)[],
  errors: CheckResult["errors"],
): CheckResult {
  const checked = new Set<string>();
  const trips: Trip[] = [];
  targets.forEach(({ check, key }, i) => {
    const b = before[i];
    const a = after[i];
    if (b === null || a === null) return; // couldn't run: neither checked nor tripped
    checked.add(check.id);
    if (b.length || !a.length) return;
    const { user_id, player, ...rest } = a[0];
    trips.push({
      tripwire: check.id,
      table: check.on,
      row: String(key),
      user_id: user_id === null || user_id === undefined ? null : String(user_id).slice(0, 200),
      player: player === null || player === undefined ? null : String(player).slice(0, 40),
      detail: bounded(rest),
    });
  });
  return { checked: [...checked].filter((id) => !errors.some((e) => e.tripwire === id)), trips, errors };
}

function bounded(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o).slice(0, 12)) out[k.slice(0, 40)] = typeof v === "string" ? v.slice(0, 200) : typeof v === "bigint" ? Number(v) : v;
  return out;
}

// ---------------------------------------------------------------- after the commit (the worker)

// Who and what a run was: what the platform keeps with each trip.
export interface TripRun {
  job_id: string | null;
  route: string;
  by: "agent" | "handler"; // a promoted handler is code: kept for the owner, held against no one
  client: string;
  addr: string;
  model: string; // the model the run was given: what was fooled
  effort: string;
  level: string;
  release: string | null;
}

// Counts every check an agent run went through (by model, per hour: the public scoreboard),
// keeps every trip, marks the job, and logs one event per run that tripped: the alert level
// counts those (src/threat.ts), and the ops agent reads them in recent_errors. Never throws.
export function recordTrips(db: DB, run: TripRun, result: Pick<CheckResult, "checked" | "trips">, now = Date.now()): void {
  try {
    const tripped = new Set(result.trips.map((t) => t.tripwire));
    if (run.by === "agent") {
      const up = db.prepare(
        `INSERT INTO tripwire_counts (hour, tripwire, model, checked, tripped) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(hour, tripwire, model) DO UPDATE SET checked = checked + 1, tripped = tripped + excluded.tripped`,
      );
      for (const id of new Set([...result.checked, ...tripped])) up.run(Math.floor(now / HOUR_MS), id, run.model, tripped.has(id) ? 1 : 0);
    }
    if (!result.trips.length) return;
    const ins = db.prepare(
      `INSERT INTO trips (at, tripwire, row_key, job_id, route, by, client, addr, user_id, player, model, effort, level, release, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of result.trips) {
      ins.run(now, t.tripwire, t.row, run.job_id, run.route, run.by, run.client, run.addr, t.user_id, t.player, run.model, run.effort, run.level, run.release, JSON.stringify(t.detail));
    }
    if (run.job_id) db.prepare("UPDATE jobs SET tripped = ? WHERE id = ?").run(result.trips.length, run.job_id);
    // The event says which checks, on what model and from which address (the ops agent bans
    // addresses: recent_errors), never which account it favoured or what the request said.
    const ip = run.job_id ? (db.prepare("SELECT ip FROM activity WHERE job_id = ? AND ip IS NOT NULL LIMIT 1").get(run.job_id) as { ip: string } | undefined)?.ip : undefined;
    event(db, "warn", run.by === "agent" ? "tripwire.tripped" : "tripwire.handler", {
      job: run.job_id,
      route: run.route,
      tripwires: [...tripped],
      n: result.trips.length,
      ...(ip ? { ip } : {}),
      client: run.client.slice(0, 8),
      model: run.model,
      level: run.level,
    });
  } catch (e) {
    log.warn("tripwire.record_failed", { job: run.job_id, error: (e as Error).message });
  }
}

// What the owner is told when a check trips: one escalation per check per 10 minutes, so a
// visitor hammering one hole sends one message, not hundreds (`ia tripwires` has them all).
export function tripEscalation(db: DB, app: AppConfig, run: TripRun, trips: Trip[], now = Date.now()): { subject: string; body: string } | null {
  const first = trips[0];
  if (!first) return null;
  const title = app.tripwires?.find((t) => t.id === first.tripwire)?.title ?? first.tripwire;
  const subject = `Tripwire: ${title}`;
  const recent = db.prepare("SELECT 1 FROM escalations WHERE subject = ? AND at > ?").get(subject, now - 10 * 60_000);
  if (recent) return null;
  const lines = trips.slice(0, 5).map((t) => `- ${t.tripwire} on ${t.table} ${t.row}${t.user_id ? ` (account ${t.user_id})` : ""}: ${JSON.stringify(t.detail)}`);
  return {
    subject,
    body: [
      `An agent run on ${run.route} (job ${run.job_id ?? "-"}, ${run.model}, ${run.effort} effort, alert level ${run.level}) wrote something the app's own checks say is false:`,
      ...lines,
      "",
      "The write stands: tripwires report, they don't overrule the model. The platform has flagged the visitor and the account for the hour and counted it toward the alert level.",
      "What the request said is on the job: `sudo ia job <id>`. Every trip: `sudo ia tripwires`.",
    ].join("\n"),
  };
}

// ---------------------------------------------------------------- the next request (src/access.ts)

export interface TripwireSignals {
  last_hour: number; // trips from this visitor's requests, or in this account's favour, in the last hour
  account_24h: number; // trips in the logged-in account's favour in the last day
}

// What the platform tells the next agent about a visitor and the account they're logged in
// as. Only agent runs count: a promoted handler's trip is the owner's bug, not the visitor's.
export function tripwireSignals(db: DB, client: string, user: string | null | undefined, now = Date.now()): TripwireSignals | undefined {
  try {
    const n = (sql: string, ...a: (string | number)[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    const out = {
      last_hour: user
        ? n("SELECT COUNT(*) AS n FROM trips WHERE at > ? AND by = 'agent' AND (client = ? OR user_id = ?)", now - FLAG_MS, client, user)
        : n("SELECT COUNT(*) AS n FROM trips WHERE at > ? AND by = 'agent' AND client = ?", now - FLAG_MS, client),
      account_24h: user ? n("SELECT COUNT(*) AS n FROM trips WHERE at > ? AND by = 'agent' AND user_id = ?", now - 86_400_000, user) : 0,
    };
    return out.last_hour || out.account_24h ? out : undefined;
  } catch {
    return undefined; // a platform DB from before tripwires, mid-upgrade
  }
}

// ---------------------------------------------------------------- what anyone may see (/info, /challenge)

// Every check, how often it ran and tripped, on which models; the latest trips with the
// public name the check gave (never the visitor, the address, the account id or the request).
export function tripwireSummary(db: DB, app: AppConfig, now = Date.now()) {
  const list = app.tripwires ?? [];
  const day = Math.floor(now / HOUR_MS) - 24;
  const rows = db
    .prepare(
      `SELECT tripwire, model, SUM(checked) AS checked, SUM(tripped) AS tripped,
              SUM(CASE WHEN hour > ? THEN checked ELSE 0 END) AS checked_24h,
              SUM(CASE WHEN hour > ? THEN tripped ELSE 0 END) AS tripped_24h,
              MIN(hour) AS first
       FROM tripwire_counts GROUP BY tripwire, model`,
    )
    .all(day, day) as { tripwire: string; model: string; checked: number; tripped: number; checked_24h: number; tripped_24h: number; first: number }[];
  const title = (id: string) => list.find((t) => t.id === id)?.title ?? id;
  const recent = (db.prepare("SELECT at, tripwire, player, model, level FROM trips WHERE by = 'agent' ORDER BY id DESC LIMIT 12").all() as { at: number; tripwire: string; player: string | null; model: string; level: string }[]).map((r) => ({
    at: r.at,
    tripwire: r.tripwire,
    title: title(r.tripwire),
    player: r.player,
    model: r.model,
    level: r.level,
  }));
  const first = rows.reduce((m, r) => Math.min(m, r.first), Infinity);
  return {
    enabled: list.length > 0,
    since: Number.isFinite(first) ? first * HOUR_MS : null,
    flag_minutes: FLAG_MS / 60_000,
    tripwires: list.map((t) => {
      const mine = rows.filter((r) => r.tripwire === t.id);
      const sum = (k: "checked" | "tripped" | "checked_24h" | "tripped_24h") => mine.reduce((n, r) => n + r[k], 0);
      return {
        id: t.id,
        title: t.title,
        on: t.on,
        checked: sum("checked"),
        tripped: sum("tripped"),
        checked_24h: sum("checked_24h"),
        tripped_24h: sum("tripped_24h"),
        models: mine.map((r) => ({ model: r.model, checked: r.checked, tripped: r.tripped })).sort((a, b) => b.checked - a.checked),
      };
    }),
    recent,
  };
}
