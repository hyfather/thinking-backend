import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PLATFORM_DIR } from "./config.ts";
import { type DB, event, tx } from "./db.ts";

// Releases: what the backend is running, and the way back. The essay's model "reads the access
// logs, sees one client probing for a pattern, and on the next run it can tighten a rate limit,
// roll back a deployment, or respond with intentionally misleading data". This is the middle one.
//
// A release is the part of site/ the backend loads: APP.md (the agent's instructions), app.json
// (routes), models.json (models, alert levels, the thinking budget) and bff.js (the app's own
// code). In a model-served app most deploys are a change of instructions, and a change of
// instructions can't be tested the way code can: production is its first real test. So every
// release the backend loads is kept, every agent run is tagged with the release it ran on, and
// the ops agent can put the site back on the release before when the new one is plainly worse
// for visitors (rollback_release, src/tools.ts). The platform (src/) is not part of a release,
// and neither is the schema: site/migrations only ever go forward.
//
// What the platform holds to, whatever the ops agent decides:
//   - one step back: to the release that served before this one, picked by the platform, and
//     only if it served better. The agent can't name a release, and can't roll forward.
//   - only a release deployed in the last 24 hours, and once: a release that is itself a
//     rollback, or one the owner put live by hand, is the owner's to change
//   - never across a schema change
//   - only when the trouble on the new release (failed runs, 5xx answers, complaints of bugs,
//     disputes and slowness) comes from 3 or more addresses. One address can't make a release
//     look broken enough to get the one before it back: that is a downgrade attack.
//   - the owner hears about every rollback (an escalation, and the webhook)
//
// The gateway and the worker each follow the live release (the newest row of release_log)
// within 2 seconds. A release that isn't the one on disk is loaded from its stored copy,
// written out under the data directory.

export const RELEASE_FILES = ["APP.md", "app.json", "models.json", "bff.js"] as const;
export type ReleaseFile = (typeof RELEASE_FILES)[number];
export type ReleaseFiles = Record<ReleaseFile, string | null>; // null: the file wasn't there

export const HOUR_MS = 3_600_000;
export const ROLLBACK_WINDOW_MS = 24 * HOUR_MS; // after a day, going back is the owner's call
export const MIN_ADDRESSES = 3; // the trouble on a release must come from this many addresses
export const MIN_BASELINE_RUNS = 5; // the release to go back to served at least this many requests
// Support desk categories (src/support.ts) a release can cause, counted as trouble.
export const COMPLAINTS = ["bug", "dispute", "slow"] as const;
const KEEP = 30; // stored releases; the live one and any in the latest log rows are always kept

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
  migrations: string[];
  label: string;
  first_seen: number;
}

// ---------------------------------------------------------------- what is on disk

// Where loadApp reads models from (src/config.ts): IA_MODELS_FILE wins over site/models.json.
export function modelsFileOf(siteDir: string): string {
  return process.env.IA_MODELS_FILE || path.join(siteDir, "models.json");
}

// What the backend would load from this site directory, and its id: the first 12 hex digits of
// a SHA-256 over the four files. A file that isn't there counts as missing, not as empty.
export function readRelease(siteDir: string, modelsFile = modelsFileOf(siteDir)): DiskRelease {
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : null);
  const files: ReleaseFiles = {
    "APP.md": read(path.join(siteDir, "APP.md")),
    "app.json": read(path.join(siteDir, "app.json")),
    "models.json": read(modelsFile),
    "bff.js": read(path.join(siteDir, "bff.js")),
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

// A name for a release a person can match to their code: IA_RELEASE_LABEL, else a REVISION file
// the deploy wrote (deploy/setup.sh, deploy/hosted.sh), else `git describe` of a checkout.
export function releaseLabel(siteDir: string): string {
  const clean = (s: string) => s.replace(/[^\w.+\-/]/g, "").slice(0, 40);
  const env = process.env.IA_RELEASE_LABEL?.trim();
  if (env) return clean(env);
  for (const f of [path.join(PLATFORM_DIR, "REVISION"), path.join(siteDir, "REVISION")]) {
    try {
      const v = clean(readFileSync(f, "utf8").trim());
      if (v) return v;
    } catch {
      /* not there */
    }
  }
  if (!existsSync(path.join(PLATFORM_DIR, ".git"))) return "";
  const r = spawnSync("git", ["describe", "--always", "--dirty=+"], { cwd: PLATFORM_DIR, encoding: "utf8", timeout: 2000 });
  return r.status === 0 ? clean(r.stdout.trim()) : "";
}

// ---------------------------------------------------------------- the log

export function liveRelease(db: DB): LogRow | null {
  return (db.prepare("SELECT id, at, release, prev, how, by, reason FROM release_log ORDER BY id DESC LIMIT 1").get() as LogRow | undefined) ?? null;
}

export function diskReleaseId(db: DB): string | null {
  return (db.prepare("SELECT value FROM meta WHERE name = 'disk_release'").get() as { value: string } | undefined)?.value ?? null;
}

// The release before this one: what was live when it was last deployed. Rolling back again from
// there walks back the deploys, never forward to the release that was just rolled back.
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

// Each process calls this at start and on reload, with what is on disk. A release not on disk
// before is a deploy: it goes live, whatever was live (a rollback included). The same release
// again (a restart, a reload with nothing changed) changes nothing, so a rollback holds until the
// owner deploys something new or rolls forward. Returns what is live now.
export function noteDisk(db: DB, r: DiskRelease, now = Date.now()): LogRow {
  return tx(db, () => {
    db.prepare("INSERT OR IGNORE INTO releases (id, files, migrations, label, first_seen) VALUES (?, ?, ?, ?, ?)").run(
      r.id,
      JSON.stringify(r.files),
      JSON.stringify(r.migrations),
      r.label,
      now,
    );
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

// Old releases go once there are more than KEEP; never one the latest log rows name.
function prune(db: DB): void {
  db.prepare(
    `DELETE FROM releases WHERE id NOT IN (SELECT release FROM (SELECT release FROM release_log ORDER BY id DESC LIMIT 50))
       AND id NOT IN (SELECT prev FROM (SELECT prev FROM release_log WHERE prev IS NOT NULL ORDER BY id DESC LIMIT 50))
       AND id NOT IN (SELECT value FROM meta WHERE name = 'disk_release')
       AND id NOT IN (SELECT id FROM releases ORDER BY first_seen DESC LIMIT ${KEEP})`,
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

// The directory to load a release from: the site directory for the release on disk, else its
// stored copy, written out under the data directory (once; a release's files never change).
export function releaseDir(db: DB, dirs: { siteDir: string; dataDir: string }, id: string): string {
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

// ---------------------------------------------------------------- how a release is doing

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
  routes: { route: string; runs: number; trouble: number; refused: number; p50_ms: number | null }[];
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.ceil(s.length / 2) - 1];
};

// How a release did between `from` and `until`: its agent runs (tagged with the release they ran
// on) and the complaints the support desk filed meanwhile. Addresses are the budget's salted
// hashes (src/budget.ts addrKey), counted, never shown.
export function health(db: DB, release: string, from: number, until: number, ticketWindows: [number, number][] = [[from, until]]): Health {
  const rows = db
    .prepare(
      `SELECT route, client, addr, state, CAST(json_extract(response, '$.status') AS INTEGER) AS status,
              finished_at - COALESCE(started_at, created_at) AS ms, cost_usd
       FROM jobs WHERE kind = 'http' AND release = ? AND finished_at >= ? AND finished_at < ? LIMIT 50000`,
    )
    .all(release, from, until) as { route: string; client: string; addr: string; state: string; status: number | null; ms: number | null; cost_usd: number | null }[];
  // Tickets aren't tagged with a release: the ones filed while it was live are its.
  const windows = ticketWindows.slice(-12);
  const tickets = windows.length
    ? (db
        .prepare(`SELECT category, addr FROM tickets WHERE (${windows.map(() => "(at >= ? AND at < ?)").join(" OR ")}) AND category IN (${COMPLAINTS.map(() => "?").join(",")}) LIMIT 50000`)
        .all(...windows.flat(), ...COMPLAINTS) as { category: (typeof COMPLAINTS)[number]; addr: string }[])
    : [];

  const h: Health = {
    runs: rows.length,
    failed: 0,
    server_errors: 0,
    refused: 0,
    complaints: { bug: 0, dispute: 0, slow: 0 },
    trouble: 0,
    trouble_pct: 0,
    refused_pct: 0,
    p50_ms: null,
    usd_per_run: null,
    visitors: new Set(rows.map((r) => r.client)).size,
    addresses: new Set(rows.map((r) => r.addr)).size,
    trouble_addresses: 0,
    top_address_share_pct: 0,
    routes: [],
  };
  const byAddr = new Map<string, number>();
  const blame = (addr: string) => byAddr.set(addr || "-", (byAddr.get(addr || "-") ?? 0) + 1);
  const routes = new Map<string, { runs: number; trouble: number; refused: number; ms: number[] }>();
  const ms: number[] = [];
  let usd = 0;
  let billed = 0;
  for (const r of rows) {
    const rt = routes.get(r.route) ?? { runs: 0, trouble: 0, refused: 0, ms: [] };
    routes.set(r.route, rt);
    rt.runs++;
    if (r.ms !== null && r.ms >= 0) (ms.push(r.ms), rt.ms.push(r.ms));
    if (r.cost_usd !== null) (usd += r.cost_usd, billed++);
    if (r.state === "failed") (h.failed++, rt.trouble++, blame(r.addr));
    else if ((r.status ?? 0) >= 500) (h.server_errors++, rt.trouble++, blame(r.addr));
    else if ((r.status ?? 0) >= 400) (h.refused++, rt.refused++);
  }
  for (const t of tickets) (h.complaints[t.category]++, blame(t.addr));
  h.trouble = h.failed + h.server_errors + tickets.length;
  h.trouble_pct = pct(h.trouble, h.runs);
  h.refused_pct = pct(h.refused, h.runs);
  h.p50_ms = median(ms);
  h.usd_per_run = billed ? Math.round((usd / billed) * 1e6) / 1e6 : null;
  h.trouble_addresses = byAddr.size;
  h.top_address_share_pct = h.trouble ? pct(Math.max(...byAddr.values()), h.trouble) : 0;
  h.routes = [...routes]
    .map(([route, o]) => ({ route, runs: o.runs, trouble: o.trouble, refused: o.refused, p50_ms: median(o.ms) }))
    .sort((a, b) => b.runs - a.runs)
    .slice(0, 8);
  return h;
}

// When each release was live, oldest first: [from, until) with how it went live.
export function periods(db: DB): (LogRow & { until: number | null })[] {
  const rows = db.prepare("SELECT id, at, release, prev, how, by, reason FROM release_log ORDER BY id").all() as unknown as LogRow[];
  return rows.map((r, i) => ({ ...r, until: rows[i + 1]?.at ?? null }));
}

// The live release next to the one before it: since the deploy, against everything the previous
// release answered in the week before it (the complaints from while it was live). Null unless the
// live release is a deploy with one before it.
export const BASELINE_MS = 7 * 24 * HOUR_MS;
export function comparison(db: DB, now = Date.now()) {
  const live = liveRelease(db);
  if (!live || live.how !== "deploy" || !live.prev || live.prev === live.release) return null;
  const since = live.at - BASELINE_MS;
  const stretches = periods(db)
    .filter((p) => p.release === live.prev && p.id < live.id)
    .map((p) => [Math.max(p.at, since), Math.min(p.until ?? live.at, live.at)] as [number, number])
    .filter(([a, b]) => b > a);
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
  const prev = storedRelease(db, live.prev);
  if (!cur || !prev) return no(`release ${live.prev} is no longer stored`);
  const added = cur.migrations.filter((m) => !prev.migrations.includes(m));
  const gone = prev.migrations.filter((m) => !cur.migrations.includes(m));
  if (added.length || gone.length) return no(`the schema changed since ${live.prev} was live (${[...added.map((m) => `+${m}`), ...gone.map((m) => `-${m}`)].join(", ")}): migrations only go forward, so going back is the owner's call`);
  const c = comparison(db, now)!;
  if (!c.now.trouble) return no("this release has had no trouble: nothing to roll back from");
  if (c.now.trouble_addresses < MIN_ADDRESSES)
    return no(`the trouble on this release comes from ${c.now.trouble_addresses} address${c.now.trouble_addresses === 1 ? "" : "es"}; a rollback needs ${MIN_ADDRESSES} or more, so a visitor or two can't force one`);
  if (c.before.runs < MIN_BASELINE_RUNS) return no(`release ${live.prev} answered only ${c.before.runs} requests while it was live: too few to know it did better`);
  if (c.before.trouble_pct >= c.now.trouble_pct) return no(`release ${live.prev} had as much trouble (${c.before.trouble_pct}% of runs) as this one (${c.now.trouble_pct}%): going back wouldn't help`);
  return { ok: true, from: live.release, to: live.prev };
}

// ---------------------------------------------------------------- changing what is live

export type Switch = { ok: true; from: string; to: string; schema: string[] } | { ok: false; why: string };

// Back to an earlier release. The ops agent (by "ops:<job id>") gets the one rollbackCheck allows
// and nothing else; the operator may name any stored release, the schema notwithstanding.
export function rollBack(db: DB, o: { by: string; reason: string; to?: string | null }, now = Date.now()): Switch {
  return tx(db, () => {
    const live = liveRelease(db);
    if (!live) return { ok: false, why: "no release has been recorded yet" };
    let to: string;
    if (o.by.startsWith("ops:")) {
      const c = rollbackCheck(db, now);
      if (!c.ok) return c;
      to = c.to;
    } else {
      const want = o.to ?? previousOf(db, live.release);
      if (!want) return { ok: false, why: `there is no release before ${live.release} to go back to` };
      // By id, the start of one (4 characters or more), or the label it was deployed under.
      const hex = /^[0-9a-f]{4,12}$/.test(want) ? want : "-";
      const found = db.prepare("SELECT id FROM releases WHERE id LIKE ? OR label = ? ORDER BY first_seen DESC LIMIT 2").all(`${hex}%`, want) as { id: string }[];
      if (found.length !== 1) return { ok: false, why: found.length ? `${want} matches more than one release: give more of its id` : `no stored release ${want}` };
      to = found[0].id;
    }
    if (to === live.release) return { ok: false, why: `release ${to} is already live` };
    const cur = storedRelease(db, live.release);
    const target = storedRelease(db, to);
    const schema = [...(cur?.migrations ?? []).filter((m) => !target?.migrations.includes(m)).map((m) => `+${m}`), ...(target?.migrations ?? []).filter((m) => !cur?.migrations.includes(m)).map((m) => `-${m}`)];
    db.prepare("INSERT INTO release_log (at, release, prev, how, by, reason) VALUES (?, ?, ?, 'rollback', ?, ?)").run(now, to, live.release, o.by, o.reason);
    event(db, "warn", "release.rollback", { from: live.release, to, by: o.by, reason: o.reason });
    return { ok: true, from: live.release, to, schema };
  });
}

// The operator puts the release on disk back live (after a rollback).
export function rollForward(db: DB, o: { by: string; reason: string }, now = Date.now()): Switch {
  return tx(db, () => {
    const live = liveRelease(db);
    const disk = diskReleaseId(db);
    if (!live || !disk) return { ok: false, why: "no release has been recorded yet" };
    if (live.release === disk) return { ok: false, why: `the release on disk (${disk}) is already live` };
    db.prepare("INSERT INTO release_log (at, release, prev, how, by, reason) VALUES (?, ?, ?, 'rollforward', ?, ?)").run(now, disk, live.release, o.by, o.reason);
    event(db, "warn", "release.rollforward", { from: live.release, to: disk, by: o.by, reason: o.reason });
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
  const c = comparison(db, now);
  const check = rollbackCheck(db, now);
  return {
    ...base,
    ...(c && now - live.at <= ROLLBACK_WINDOW_MS ? { since_deploy: c.now, previous_release_when_live: c.before } : {}),
    rollback: check.ok ? { possible: true, to: check.to } : { possible: false, why_not: check.why },
  };
}

// What anyone may see (/info): which release is live and how it got there, the latest releases
// with their numbers, and every change with the reason given. Counts, never who.
export function releasesSummary(db: DB, now = Date.now()) {
  const all = periods(db);
  const live = all[all.length - 1] ?? null;
  const order: string[] = [];
  for (let i = all.length - 1; i >= 0 && order.length < 6; i--) if (!order.includes(all[i].release)) order.push(all[i].release);
  const releases = order.map((id) => {
    const rel = storedRelease(db, id);
    const mine = all.filter((p) => p.release === id);
    // Every run tagged with it (the job records go back IA_RETAIN_DAYS), and the complaints filed
    // while it was live.
    const h = health(db, id, 0, now + 1, mine.map((p) => [p.at, p.until ?? now + 1]));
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
        // An ops agent's or an operator's reason: about metrics, never a visitor's words.
        reason: p.reason ? p.reason.slice(0, 400) : null,
        prev_live_min: p.how !== "deploy" && prevStart !== null ? Math.max(0, Math.round((p.at - prevStart) / 60_000)) : null,
      };
    });
  const week = now - 7 * 24 * HOUR_MS;
  return {
    now,
    live: live ? { id: live.release, since: live.at, how: live.how, by: who(live.by), label: storedRelease(db, live.release)?.label || null } : null,
    deploys_7d: all.filter((p) => p.how === "deploy" && p.at > week).length,
    rollbacks_7d: all.filter((p) => p.how === "rollback" && p.at > week).length,
    releases,
    changes,
    rules: { window_h: ROLLBACK_WINDOW_MS / HOUR_MS, min_addresses: MIN_ADDRESSES, min_baseline_runs: MIN_BASELINE_RUNS, complaints: COMPLAINTS },
  };
}
