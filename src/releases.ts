import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config, loadApp, PLATFORM_DIR } from "./config.ts";
import { type DB, event, tx } from "./db.ts";

// Releases: what the backend is running, and the way back. The essay's model "reads the access
// logs, sees one client probing for a pattern, and on the next run it can tighten a rate limit,
// roll back a deployment, or respond with intentionally misleading data". This is the middle one.
//
// A release is the part of site/ the backend loads: APP.md (the agent's instructions), app.json
// (routes) and models.json (models, alert levels, the thinking budget). No code: nothing of the
// app's runs in the request path but the model. In a model-served app a deploy is a change of
// instructions, and a change of instructions can't
// be tested the way code can: production is its first real test. So every release the backend
// loads is kept, every agent run is tagged with the release it ran on, and the ops agent can put
// the site back on the release before when the new one is plainly worse for visitors
// (rollback_release, src/tools.ts). The platform (src/) is not part of a release, and neither is
// the schema: site/migrations only ever go forward.
//
// What the platform holds to, whatever the ops agent decides:
//   - one step back: to the release that was live before this deploy, picked by the platform, and
//     only an older one. The agent can't name a release, and can't roll forward (not even to a
//     release the owner reverted).
//   - only a release deployed in the last 24 hours, and once: a release that is itself a
//     rollback, or one the owner put live by hand, is the owner's to change
//   - never to a release that ran on another schema than the one applied now
//   - never on a visitor or two's say-so (a downgrade attack: making today's release look broken
//     to get yesterday's back). The two addresses with the most trouble are set aside; everyone
//     else must still show failed runs or 5xx answers from at least two more addresses, and a
//     clearly bigger share of them in trouble than on the release before. Complaints to the
//     support desk count as trouble, never on their own.
//   - never to a release that doesn't load any more
//   - the owner hears about every rollback (an escalation, and the webhook)
//
// The gateway and the worker each follow the live release (the newest row of release_log)
// within 2 seconds. A release that isn't the one on disk is loaded from its stored copy,
// written out under the data directory.

export const RELEASE_FILES = ["APP.md", "app.json", "models.json"] as const;
export type ReleaseFile = (typeof RELEASE_FILES)[number];
export type ReleaseFiles = Record<ReleaseFile, string | null>; // null: the file wasn't there

export const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const ROLLBACK_WINDOW_MS = 24 * HOUR_MS; // after a day, going back is the owner's call
export const SET_ASIDE = 2; // the addresses with the most trouble, left out when judging a release
export const MIN_FAILING = 2; // among everyone else, failed runs or 5xx answers from this many addresses
export const MIN_ADDRESSES = SET_ASIDE + MIN_FAILING; // so the fewest that can make a rollback possible
export const MARGIN_PTS = 10; // and a share in trouble this many points over the release before (and twice it)
export const MIN_BASELINE_RUNS = 5; // the release to go back to served at least this many requests
// Support desk categories (src/support.ts) a release can cause, counted as trouble.
export const COMPLAINTS = ["bug", "dispute", "slow"] as const;

export interface DiskRelease {
  id: string;
  files: ReleaseFiles;
  migrations: string[];
  label: string;
}

export type How = "deploy" | "rollback" | "rollforward";
export interface LogRow {
  id: number;
  at: number;
  release: string;
  prev: string | null;
  how: How;
  by: string; // disk (a deploy) | ops:<job id> | operator
  reason: string;
}

export interface StoredRelease {
  id: string;
  files: ReleaseFiles;
  migrations: string[]; // the schema it last ran on
  label: string;
  first_seen: number;
}

// ---------------------------------------------------------------- what is on disk

// Where loadApp reads models from (src/config.ts): IA_MODELS_FILE wins over site/models.json.
export function modelsFileOf(siteDir: string): string {
  return process.env.IA_MODELS_FILE || path.join(siteDir, "models.json");
}

// What the backend would load from this site directory, and its id: the first 12 hex digits of
// a SHA-256 over the three files. A file that isn't there counts as missing, not as empty.
export function readRelease(siteDir: string, modelsFile = modelsFileOf(siteDir)): DiskRelease {
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : null);
  const files: ReleaseFiles = {
    "APP.md": read(path.join(siteDir, "APP.md")),
    "app.json": read(path.join(siteDir, "app.json")),
    "models.json": read(modelsFile),
  };
  return { id: releaseId(files), files, migrations: migrationIds(siteDir), label: releaseLabel(siteDir) };
}

export function releaseId(files: ReleaseFiles): string {
  const h = createHash("sha256");
  for (const f of RELEASE_FILES) {
    const v = files[f];
    h.update(`${f}\n${v === null ? "-" : `${Buffer.byteLength(v)}\n${v}`}\n`);
  }
  return h.digest("hex").slice(0, 12);
}

// The schema a release expects: the migrations in its site/migrations, by id.
export function migrationIds(siteDir: string): string[] {
  const dir = path.join(siteDir, "migrations");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d{3,}_[\w-]+\.(sql|mjs)$/.test(f))
    .sort()
    .map((f) => f.replace(/\.(sql|mjs)$/, ""));
}

// A name for a release a person can match to their code: IA_RELEASE_LABEL, else the REVISION
// file deploy/setup.sh writes, else `git describe` of a checkout, else the REVISION
// deploy/hosted.sh sends up with site/.
export function releaseLabel(siteDir: string): string {
  const clean = (s: string) => s.replace(/[^\w.+\-/]/g, "").slice(0, 40);
  const file = (f: string) => {
    try {
      return clean(readFileSync(f, "utf8").trim());
    } catch {
      return "";
    }
  };
  const env = process.env.IA_RELEASE_LABEL?.trim();
  if (env) return clean(env);
  const installed = file(path.join(PLATFORM_DIR, "REVISION"));
  if (installed) return installed;
  if (existsSync(path.join(PLATFORM_DIR, ".git"))) {
    const r = spawnSync("git", ["describe", "--always", "--dirty=+"], { cwd: PLATFORM_DIR, encoding: "utf8", timeout: 2000 });
    if (r.status === 0) return clean(r.stdout.trim());
  }
  return file(path.join(siteDir, "REVISION"));
}

// ---------------------------------------------------------------- the log

export function liveRelease(db: DB): LogRow | null {
  return (db.prepare("SELECT id, at, release, prev, how, by, reason FROM release_log ORDER BY id DESC LIMIT 1").get() as LogRow | undefined) ?? null;
}

export function diskReleaseId(db: DB): string | null {
  return (db.prepare("SELECT value FROM meta WHERE name = 'disk_release'").get() as { value: string } | undefined)?.value ?? null;
}

// The release before this one: what was live when it was last deployed.
export function previousOf(db: DB, id: string): string | null {
  const r = db.prepare("SELECT prev FROM release_log WHERE release = ? AND how = 'deploy' ORDER BY id DESC LIMIT 1").get(id) as { prev: string | null } | undefined;
  return r?.prev && r.prev !== id ? r.prev : null;
}

export function storedRelease(db: DB, id: string): StoredRelease | null {
  const r = db.prepare("SELECT id, files, migrations, label, first_seen FROM releases WHERE id = ?").get(id) as
    | { id: string; files: string; migrations: string; label: string; first_seen: number }
    | undefined;
  return r ? { ...r, files: JSON.parse(r.files) as ReleaseFiles, migrations: JSON.parse(r.migrations) as string[] } : null;
}

// A stored release by its id, the start of one (4 hex digits or more), or the label it was
// deployed under. Exactly one, or why not.
export function findRelease(db: DB, want: string): { id: string } | { error: string } {
  const hex = /^[0-9a-f]{4,12}$/.test(want) ? want : null;
  const found = db
    .prepare("SELECT id FROM releases WHERE (? IS NOT NULL AND id LIKE ? || '%') OR label = ? ORDER BY first_seen DESC LIMIT 2")
    .all(hex, hex, want) as { id: string }[];
  if (!want) return { error: "no release given" };
  if (found.length === 1) return { id: found[0].id };
  return { error: found.length ? `${want} matches more than one release: give more of its id` : `no stored release ${want}` };
}

// The schema applied now: the migrations of the release on disk, which ran when it was loaded.
function appliedMigrations(db: DB): string[] | null {
  const disk = diskReleaseId(db);
  return disk ? (storedRelease(db, disk)?.migrations ?? null) : null;
}
const schemaDiff = (applied: string[], target: string[]) => [
  ...applied.filter((m) => !target.includes(m)).map((m) => `+${m}`),
  ...target.filter((m) => !applied.includes(m)).map((m) => `-${m}`),
];

// Each process calls this at start and on reload, with what is on disk (its migrations already
// applied). A release not on disk before is a deploy: it goes live, whatever was live (a rollback
// included). The same release again (a restart, a reload with nothing changed) changes nothing,
// so a rollback holds until the owner deploys something new or rolls forward. Either way the
// release on disk is recorded with the schema it runs on now. Returns what is live now.
export function noteDisk(db: DB, r: DiskRelease, now = Date.now()): LogRow {
  return tx(db, () => {
    db.prepare(
      `INSERT INTO releases (id, files, migrations, label, first_seen) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET migrations = excluded.migrations`,
    ).run(r.id, JSON.stringify(r.files), JSON.stringify(r.migrations), r.label, now);
    const live = liveRelease(db);
    if (diskReleaseId(db) !== r.id || !live) {
      db.prepare("INSERT INTO meta (name, value) VALUES ('disk_release', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(r.id);
      if (live?.release !== r.id) {
        db.prepare("INSERT INTO release_log (at, release, prev, how, by, reason) VALUES (?, ?, ?, 'deploy', 'disk', '')").run(now, r.id, live?.release ?? null);
        event(db, "info", "release.deploy", { release: r.id, label: r.label, prev: live?.release ?? null });
      }
      prune(db);
    }
    return liveRelease(db)!;
  });
}

// Releases the latest 50 log rows don't name go, and the log keeps 500 rows.
function prune(db: DB): void {
  db.prepare(
    `DELETE FROM releases WHERE id NOT IN (SELECT release FROM (SELECT release FROM release_log ORDER BY id DESC LIMIT 50))
       AND id NOT IN (SELECT prev FROM (SELECT prev FROM release_log WHERE prev IS NOT NULL ORDER BY id DESC LIMIT 50))
       AND id NOT IN (SELECT value FROM meta WHERE name = 'disk_release')`,
  ).run();
  db.prepare("DELETE FROM release_log WHERE id NOT IN (SELECT id FROM release_log ORDER BY id DESC LIMIT 500)").run();
}

// Written-out copies of releases that are no longer stored (the worker, now and then).
export function sweepDirs(db: DB, dataDir: string): void {
  const root = path.join(dataDir, "releases");
  if (!existsSync(root)) return;
  const keep = new Set((db.prepare("SELECT id FROM releases").all() as { id: string }[]).map((r) => r.id));
  for (const d of readdirSync(root)) if (/^[0-9a-f]{12}$/.test(d) && !keep.has(d)) rmSync(path.join(root, d), { recursive: true, force: true });
}

export interface Dirs {
  siteDir: string;
  dataDir: string;
}

// The directory to load a release from: the site directory for the release on disk, else its
// stored copy, written out under the data directory (once; a release's files never change).
export function releaseDir(db: DB, dirs: Dirs, id: string): string {
  if (id === diskReleaseId(db)) return dirs.siteDir;
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error(`not a release id: ${id}`);
  const rel = storedRelease(db, id);
  if (!rel) throw new Error(`release ${id} is not stored`);
  const dir = path.join(dirs.dataDir, "releases", id);
  mkdirSync(dir, { recursive: true });
  for (const f of RELEASE_FILES) {
    const p = path.join(dir, f);
    const want = rel.files[f];
    if (want === null) rmSync(p, { force: true });
    else if (!existsSync(p) || readFileSync(p, "utf8") !== want) {
      // Both processes may write the same file: rename, so neither ever reads half of one.
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, want);
      renameSync(tmp, p);
    }
  }
  return dir;
}

// A release's settings, as a process would load them. A release stored when the app still had
// code of its own in the request path (site/bff.js: lookups, validation, logins) can't run any
// more: its instructions leave to that code what nothing does now.
export function loadRelease(db: DB, dirs: Dirs, id: string) {
  const dir = releaseDir(db, dirs, id);
  if (dir !== dirs.siteDir && (storedRelease(db, id)?.files as Record<string, string | null> | undefined)?.["bff.js"]) {
    throw new Error(`release ${id} relied on site/bff.js, app code in the request path, which the platform no longer runs`);
  }
  return { dir, ...loadApp(dir, dir === dirs.siteDir ? undefined : path.join(dir, "models.json")) };
}
// Why a release wouldn't load now (the platform's validation may have changed since it ran), or null.
function unloadableWhy(db: DB, dirs: Dirs, id: string): string | null {
  try {
    loadRelease(db, dirs, id);
    return null;
  } catch (e) {
    return (e as Error).message.split("\n").slice(0, 3).join(" ").slice(0, 300);
  }
}

// ---------------------------------------------------------------- how a release is doing

// The visitors' side of a release with the SET_ASIDE addresses that had the most trouble left out.
export interface Rest {
  addresses: number; // the other addresses that ran requests or complained
  trouble_addresses: number; // of those, how many had any trouble
  failing_addresses: number; // of those, how many had a failed run or a 5xx answer
  trouble_share_pct: number; // trouble_addresses / addresses
}

export interface Health {
  runs: number; // agent runs answering requests on this release, in the window
  failed: number; // ended without an answer: timed out or crashed (the visitor got 502/504)
  server_errors: number; // answered with a 5xx
  refused: number; // answered with a 4xx
  complaints: Record<(typeof COMPLAINTS)[number], number>; // support tickets filed under these, in the window
  trouble: number; // failed + server_errors + complaints
  trouble_pct: number; // trouble per run
  refused_pct: number;
  p50_ms: number | null; // how long a run took (not the queue)
  usd_per_run: number | null;
  visitors: number; // distinct visitors whose requests ran
  addresses: number; // distinct addresses behind them
  trouble_addresses: number; // distinct addresses behind the trouble
  top_address_share_pct: number; // the share of the trouble from the one address with the most
  set_aside_share_pct: number; // the share of the trouble from the SET_ASIDE addresses with the most
  rest: Rest; // everyone else
  routes: { route: string; runs: number; trouble: number; refused: number }[];
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
// A job's HTTP status: the column, or (rows from before it) the stored response.
const STATUS = "COALESCE(status, CAST(json_extract(response, '$.status') AS INTEGER))";

// How a release did between `from` and `until`: its agent runs (tagged with the release they ran
// on) and the complaints the support desk filed in `ticketWindows` (by default the same span).
// Counted in SQL, per address: addresses are the budget's salted hashes (src/budget.ts addrKey),
// counted, never shown.
export function health(db: DB, release: string, from: number, until: number, ticketWindows: [number, number][] = [[from, until]]): Health {
  const where = "kind = 'http' AND release = ? AND finished_at >= ? AND finished_at < ?";
  const perAddr = db
    .prepare(
      `SELECT addr, COUNT(*) AS runs, SUM(state = 'failed') AS failed, SUM(state != 'failed' AND st >= 500) AS server_errors,
              SUM(state != 'failed' AND st >= 400 AND st < 500) AS refused, SUM(COALESCE(cost_usd, 0)) AS usd, SUM(cost_usd IS NOT NULL) AS billed
       FROM (SELECT addr, state, cost_usd, ${STATUS} AS st FROM jobs WHERE ${where}) GROUP BY addr`,
    )
    .all(release, from, until) as { addr: string; runs: number; failed: number; server_errors: number; refused: number; usd: number; billed: number }[];
  const windows = ticketWindows.filter(([a, b]) => b > a).slice(-12);
  // Tickets aren't tagged with a release: the ones filed while it was live are its.
  const tickets = windows.length
    ? (db
        .prepare(`SELECT addr, category, COUNT(*) AS n FROM tickets WHERE (${windows.map(() => "(at >= ? AND at < ?)").join(" OR ")}) AND category IN (${COMPLAINTS.map(() => "?").join(",")}) GROUP BY addr, category`)
        .all(...windows.flat(), ...COMPLAINTS) as { addr: string; category: (typeof COMPLAINTS)[number]; n: number }[])
    : [];

  const h: Health = {
    runs: 0,
    failed: 0,
    server_errors: 0,
    refused: 0,
    complaints: { bug: 0, dispute: 0, slow: 0 },
    trouble: 0,
    trouble_pct: 0,
    refused_pct: 0,
    p50_ms: null,
    usd_per_run: null,
    visitors: 0,
    addresses: perAddr.length,
    trouble_addresses: 0,
    top_address_share_pct: 0,
    set_aside_share_pct: 0,
    rest: { addresses: 0, trouble_addresses: 0, failing_addresses: 0, trouble_share_pct: 0 },
    routes: [],
  };
  const addrs = new Map<string, { hard: number; complaints: number }>();
  const at = (a: string) => addrs.get(a || "-") ?? addrs.set(a || "-", { hard: 0, complaints: 0 }).get(a || "-")!;
  let usd = 0;
  let billed = 0;
  for (const r of perAddr) {
    h.runs += r.runs;
    h.failed += r.failed;
    h.server_errors += r.server_errors;
    h.refused += r.refused;
    usd += r.usd;
    billed += r.billed;
    at(r.addr).hard += r.failed + r.server_errors;
  }
  for (const t of tickets) {
    h.complaints[t.category] += t.n;
    at(t.addr).complaints += t.n;
  }
  const complaints = h.complaints.bug + h.complaints.dispute + h.complaints.slow;
  h.trouble = h.failed + h.server_errors + complaints;
  h.trouble_pct = pct(h.trouble, h.runs);
  h.refused_pct = pct(h.refused, h.runs);
  h.usd_per_run = billed ? Math.round((usd / billed) * 1e6) / 1e6 : null;
  const troubled = [...addrs.values()].map((a) => ({ ...a, trouble: a.hard + a.complaints })).filter((a) => a.trouble > 0);
  troubled.sort((a, b) => b.trouble - a.trouble || b.hard - a.hard);
  h.trouble_addresses = troubled.length;
  h.top_address_share_pct = h.trouble ? pct(troubled[0]?.trouble ?? 0, h.trouble) : 0;
  const aside = troubled.slice(0, SET_ASIDE);
  const others = troubled.slice(SET_ASIDE);
  h.set_aside_share_pct = h.trouble ? pct(aside.reduce((n, a) => n + a.trouble, 0), h.trouble) : 0;
  const everyone = addrs.size; // addresses that ran requests or complained
  h.rest = {
    addresses: everyone - aside.length,
    trouble_addresses: others.length,
    failing_addresses: others.filter((a) => a.hard > 0).length,
    trouble_share_pct: pct(others.length, everyone - aside.length),
  };
  if (h.runs) {
    h.visitors = (db.prepare(`SELECT COUNT(DISTINCT client) AS n FROM jobs WHERE ${where}`).get(release, from, until) as { n: number }).n;
    const mid = db
      .prepare(`SELECT ms FROM (SELECT finished_at - COALESCE(started_at, created_at) AS ms FROM jobs WHERE ${where}) WHERE ms >= 0 ORDER BY ms LIMIT 1 OFFSET ?`)
      .get(release, from, until, Math.max(0, Math.ceil(h.runs / 2) - 1)) as { ms: number } | undefined;
    h.p50_ms = mid?.ms ?? null;
    h.routes = db
      .prepare(
        `SELECT route, COUNT(*) AS runs, SUM(state = 'failed' OR st >= 500) AS trouble, SUM(state != 'failed' AND st >= 400 AND st < 500) AS refused
         FROM (SELECT route, state, ${STATUS} AS st FROM jobs WHERE ${where}) GROUP BY route ORDER BY runs DESC LIMIT 8`,
      )
      .all(release, from, until) as Health["routes"];
  }
  return h;
}

// When each release was live, oldest first: [from, until) with how it went live.
export function periods(db: DB): (LogRow & { until: number | null })[] {
  const rows = db.prepare("SELECT id, at, release, prev, how, by, reason FROM release_log ORDER BY id").all() as unknown as LogRow[];
  return rows.map((r, i) => ({ ...r, until: rows[i + 1]?.at ?? null }));
}

// How far back the job records go (they are pruned after IA_RETAIN_DAYS): complaints older than
// that have no runs left to weigh them against.
const keptSince = (now: number) => now - config.retainDays * DAY_MS;

// The live release next to the one before it: since the deploy, against what the previous
// release answered in the week before it (complaints counted while it was live). Null unless the
// live release is a deploy with one before it.
export const BASELINE_MS = 7 * DAY_MS;
export function comparison(db: DB, now = Date.now()) {
  const live = liveRelease(db);
  if (!live || live.how !== "deploy" || !live.prev || live.prev === live.release) return null;
  const since = Math.max(live.at - BASELINE_MS, keptSince(now));
  const stretches = periods(db)
    .filter((p) => p.release === live.prev && p.id < live.id)
    .map((p) => [Math.max(p.at, since), Math.min(p.until ?? live.at, live.at)] as [number, number]);
  return {
    live,
    now: health(db, live.release, live.at, now + 1),
    before: health(db, live.prev, since, live.at, stretches),
  };
}

export type Check = { ok: true; from: string; to: string } | { ok: false; why: string };

// Whether the ops agent may roll back now. The order is the order a person would ask in.
export function rollbackCheck(db: DB, now = Date.now()): Check {
  const no = (why: string): Check => ({ ok: false, why });
  const live = liveRelease(db);
  if (!live) return no("no release has been recorded yet");
  if (live.how === "rollback") return no(`this release is already a rollback (${who(live.by)}): going back further is the owner's call`);
  if (live.how === "rollforward") return no("the owner put this release live by hand: only they take it down");
  if (!live.prev || live.prev === live.release) return no("there is no earlier release to go back to");
  const age = now - live.at;
  if (age > ROLLBACK_WINDOW_MS) return no(`this release has been live for ${Math.floor(age / HOUR_MS)} hours; after ${ROLLBACK_WINDOW_MS / HOUR_MS} a rollback is the owner's call`);
  const cur = storedRelease(db, live.release);
  if (!cur) return no(`the live release ${live.release} is not stored`);
  const prev = storedRelease(db, live.prev);
  if (!prev) return no(`release ${live.prev}, the one before, is no longer stored`);
  if (prev.first_seen > cur.first_seen) return no(`release ${live.prev}, the one live before this deploy, is newer than this one: the owner went back to this release on purpose, and only they can undo that`);
  const diff = schemaDiff(appliedMigrations(db) ?? cur.migrations, prev.migrations);
  if (diff.length) return no(`release ${live.prev} ran on another schema than the one applied now (${diff.join(", ")}): migrations only go forward, so going back is the owner's call`);
  const c = comparison(db, now)!;
  if (!c.now.trouble) return no("this release has had no trouble: nothing to roll back from");
  if (c.before.runs < MIN_BASELINE_RUNS) return no(`release ${live.prev} answered only ${c.before.runs} requests in the week before this deploy: too few to know it did better`);
  const r = c.now.rest;
  const b = c.before.rest;
  if (c.now.trouble_addresses < MIN_ADDRESSES || r.failing_addresses < MIN_FAILING)
    return no(
      `set aside the ${SET_ASIDE} addresses with the most trouble, and ${r.failing_addresses ? `only ${r.failing_addresses} other address${r.failing_addresses === 1 ? "" : "es"}` : "no other address"} had a failed run or a 5xx answer${r.trouble_addresses > r.failing_addresses ? ` (${r.trouble_addresses - r.failing_addresses} only complained)` : ""}. A rollback needs ${MIN_FAILING} or more, so that a visitor or two can't force one, and complaints alone never do`,
    );
  if (!(r.trouble_share_pct >= 2 * b.trouble_share_pct && r.trouble_share_pct - b.trouble_share_pct >= MARGIN_PTS))
    return no(`set aside the ${SET_ASIDE} addresses with the most trouble: ${r.trouble_share_pct}% of the others had trouble on this release, against ${b.trouble_share_pct}% on release ${live.prev}. That isn't clearly worse (twice, and ${MARGIN_PTS} points more)`);
  return { ok: true, from: live.release, to: live.prev };
}

// ---------------------------------------------------------------- changing what is live

export type Switch = { ok: true; from: string; to: string; schema: string[] } | { ok: false; why: string };

// What a person or an agent wrote about a rollback is shown on the public status page: addresses,
// long ids and email addresses are taken out first.
export function scrub(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, "[email]")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?\b/g, "[address]")
    // IPv6: all eight groups, or shortened with "::" (a clock time like 12:30:45 is neither)
    .replace(/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?:\/\d{1,3})?(?![\w:])/gi, "[address]")
    .replace(/\b[0-9a-f]{16,}\b/gi, "[id]")
    .trim()
    .slice(0, 400);
}

// Back to an earlier release. The ops agent (by "ops:<job id>") gets the one rollbackCheck allows
// and nothing else; the operator may name any stored release, the schema notwithstanding, or by
// default the one before (only if it is older: after a revert, they name it). With `dirs`, a
// release that wouldn't load now is refused.
export function rollBack(db: DB, o: { by: string; reason: string; to?: string | null; dirs?: Dirs }, now = Date.now()): Switch {
  return tx(db, () => {
    const live = liveRelease(db);
    if (!live) return { ok: false, why: "no release has been recorded yet" };
    let to: string;
    if (o.by.startsWith("ops:")) {
      const c = rollbackCheck(db, now);
      if (!c.ok) return c;
      to = c.to;
    } else if (o.to) {
      const f = findRelease(db, o.to);
      if ("error" in f) return { ok: false, why: f.error };
      to = f.id;
    } else {
      const before = previousOf(db, live.release);
      if (!before) return { ok: false, why: `there is no release before ${live.release} to go back to` };
      const a = storedRelease(db, before);
      const b = storedRelease(db, live.release);
      if (a && b && a.first_seen > b.first_seen) return { ok: false, why: `the release before this deploy (${before}) is newer than ${live.release}: name the one you want (ia rollback <id>)` };
      to = before;
    }
    if (to === live.release) return { ok: false, why: `release ${to} is already live` };
    if (o.dirs) {
      const why = unloadableWhy(db, o.dirs, to);
      if (why) return { ok: false, why: `release ${to} doesn't load any more: ${why}` };
    }
    const target = storedRelease(db, to);
    const schema = schemaDiff(appliedMigrations(db) ?? [], target?.migrations ?? []);
    const reason = scrub(o.reason);
    db.prepare("INSERT INTO release_log (at, release, prev, how, by, reason) VALUES (?, ?, ?, 'rollback', ?, ?)").run(now, to, live.release, o.by, reason);
    event(db, "warn", "release.rollback", { from: live.release, to, by: o.by, reason });
    return { ok: true, from: live.release, to, schema };
  });
}

// The operator puts the release on disk back live (after a rollback).
export function rollForward(db: DB, o: { by: string; reason: string; dirs?: Dirs }, now = Date.now()): Switch {
  return tx(db, () => {
    const live = liveRelease(db);
    const disk = diskReleaseId(db);
    if (!live || !disk) return { ok: false, why: "no release has been recorded yet" };
    if (live.release === disk) return { ok: false, why: `the release on disk (${disk}) is already live` };
    if (o.dirs) {
      const why = unloadableWhy(db, o.dirs, disk);
      if (why) return { ok: false, why: `the release on disk (${disk}) doesn't load: ${why}` };
    }
    const reason = scrub(o.reason);
    db.prepare("INSERT INTO release_log (at, release, prev, how, by, reason) VALUES (?, ?, ?, 'rollforward', ?, ?)").run(now, disk, live.release, o.by, reason);
    event(db, "warn", "release.rollforward", { from: live.release, to: disk, by: o.by, reason });
    return { ok: true, from: live.release, to: disk, schema: [] };
  });
}

// ---------------------------------------------------------------- who sees what

export const who = (by: string) => (by === "disk" ? "a deploy" : by.startsWith("ops:") ? "the ops agent" : "the operator");

// What the ops agent is told each check: the live release, and while it is a fresh deploy, how it
// compares with the one before it and whether the platform would allow a rollback. Counts only.
export function releasesForOps(db: DB, now = Date.now()) {
  const live = liveRelease(db);
  if (!live) return null;
  const label = (id: string | null) => (id ? storedRelease(db, id)?.label || null : null);
  const base = {
    live: { id: live.release, label: label(live.release), since: new Date(live.at).toISOString(), age_min: Math.floor((now - live.at) / 60_000), how: live.how, by: who(live.by) },
    previous: live.prev ? { id: live.prev, label: label(live.prev) } : null,
  };
  const c = now - live.at <= ROLLBACK_WINDOW_MS ? comparison(db, now) : null;
  const check = rollbackCheck(db, now);
  return {
    ...base,
    ...(c ? { since_deploy: c.now, previous_release_when_live: c.before } : {}),
    rollback: check.ok ? { possible: true, to: check.to } : { possible: false, why_not: check.why },
  };
}

// The processes' own view: which release each one runs (the worker's heartbeat, and the gateway's).
export function servingNow(db: DB) {
  const row = (name: string) => {
    const r = db.prepare("SELECT at, data FROM heartbeats WHERE name = ?").get(name) as { at: number; data: string } | undefined;
    if (!r) return null;
    try {
      const d = JSON.parse(r.data) as { release?: string };
      return d.release ? { release: d.release, at: r.at } : null;
    } catch {
      return null;
    }
  };
  return { gateway: row("gateway_release"), worker: row("worker") };
}

// What anyone may see (/info): which release is live and how it got there, the latest releases
// with their numbers, and every change with the reason given. Counts, never who.
export function releasesSummary(db: DB, now = Date.now()) {
  const all = periods(db);
  const live = all[all.length - 1] ?? null;
  const order: string[] = [];
  for (let i = all.length - 1; i >= 0 && order.length < 6; i--) if (!order.includes(all[i].release)) order.push(all[i].release);
  const kept = keptSince(now);
  const releases = order.map((id) => {
    const rel = storedRelease(db, id);
    const mine = all.filter((p) => p.release === id);
    // Every run tagged with it that is still on record, and the complaints filed while it was live.
    const h = health(db, id, kept, now + 1, mine.map((p) => [Math.max(p.at, kept), p.until ?? now + 1]));
    return {
      id,
      label: rel?.label || null,
      first_seen: rel?.first_seen ?? null,
      live: id === live?.release,
      stretches: mine.slice(-3).map((p) => ({ from: p.at, until: p.until, how: p.how, by: who(p.by) })),
      runs: h.runs,
      failed: h.failed + h.server_errors,
      complaints: h.complaints.bug + h.complaints.dispute + h.complaints.slow,
      trouble_pct: h.trouble_pct,
      p50_ms: h.p50_ms,
    };
  });
  const changes = all
    .slice(-12)
    .reverse()
    .map((p) => {
      const prevStart = all.filter((q) => q.release === p.prev && q.id < p.id).pop()?.at ?? null;
      return {
        at: p.at,
        release: p.release,
        prev: p.prev,
        how: p.how,
        by: who(p.by),
        // The ops agent's or the operator's reason, scrubbed when it was recorded: about metrics,
        // never a visitor's words.
        reason: p.reason ? p.reason.slice(0, 400) : null,
        prev_live_min: p.how !== "deploy" && prevStart !== null ? Math.max(0, Math.round((p.at - prevStart) / 60_000)) : null,
      };
    });
  const week = now - 7 * DAY_MS;
  return {
    now,
    live: live ? { id: live.release, since: live.at, how: live.how, by: who(live.by), label: storedRelease(db, live.release)?.label || null } : null,
    deploys_7d: all.filter((p) => p.how === "deploy" && p.at > week).length,
    rollbacks_7d: all.filter((p) => p.how === "rollback" && p.at > week).length,
    releases,
    changes,
    rules: { window_h: ROLLBACK_WINDOW_MS / HOUR_MS, set_aside: SET_ASIDE, min_failing: MIN_FAILING, min_addresses: MIN_ADDRESSES, margin_pts: MARGIN_PTS, min_baseline_runs: MIN_BASELINE_RUNS, complaints: COMPLAINTS },
  };
}
