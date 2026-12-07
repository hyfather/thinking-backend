import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// One SQLite file (WAL mode) is the queue, the app's state and the ops log.
// The gateway and the worker are separate processes that share it; WAL lets
// readers and the single writer proceed concurrently. A single EC2 box doing
// a few hundred jobs/minute is nowhere near SQLite's limits; the expensive
// part of every request is the model, not the database.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,              -- http | ops
  state         TEXT NOT NULL,              -- queued | running | done | failed
  priority      INTEGER NOT NULL DEFAULT 5, -- lower runs first
  client        TEXT NOT NULL DEFAULT '',
  route         TEXT NOT NULL DEFAULT '',
  coalesce_key  TEXT,
  idem_key      TEXT,
  request       TEXT NOT NULL,
  response      TEXT,
  error         TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  worker        TEXT,
  lease_until   INTEGER,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER,
  model         TEXT,
  warm          INTEGER,
  turns         INTEGER,
  cost_usd      REAL,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  trace         TEXT,                       -- JSON steps, see src/trace.ts
  model_usage   TEXT                        -- JSON {model: {cost_usd, input_tokens, output_tokens}}, incl. advisor/fallback
);
CREATE INDEX IF NOT EXISTS jobs_claim ON jobs(state, priority, created_at);
CREATE INDEX IF NOT EXISTS jobs_coalesce ON jobs(coalesce_key, state);
CREATE INDEX IF NOT EXISTS jobs_idem ON jobs(idem_key);
CREATE INDEX IF NOT EXISTS jobs_client ON jobs(client, state);
CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finished_at);

-- What each browser session asked for and how it was answered (the frontend's
-- activity panel). What the gateway sent without a new run (a cached answer, a
-- reflex, a refusal) is stored here; agent answers are read from the job row.
CREATE TABLE IF NOT EXISTS activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session    TEXT NOT NULL,
  at         INTEGER NOT NULL,
  method     TEXT NOT NULL,
  path       TEXT NOT NULL,
  query      TEXT NOT NULL DEFAULT '{}',
  body       TEXT,                         -- request body preview
  handled_by TEXT NOT NULL,                -- agent | coalesced | cache | handler | reflex | gateway | budget | desk (bff: rows from before the app's own code was removed)
  job_id     TEXT,
  status     INTEGER,                      -- for answers not produced by a job
  response   TEXT,                         -- response body preview, same
  ms         INTEGER
);
CREATE INDEX IF NOT EXISTS activity_session ON activity(session, id);
CREATE INDEX IF NOT EXISTS activity_at ON activity(at);

-- (The app's own data lives in app.sqlite, src/store.ts. Older versions kept it
-- here in a key-value table "kv"; migration 002_import_kv copies it across.)

-- Gateway response cache (src/cache.ts): answers the agent marked public, each
-- with the epochs of the app tables it read; stale as soon as one of them moves.
CREATE TABLE IF NOT EXISTS cache (
  key        TEXT PRIMARY KEY,
  response   TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  deps       TEXT NOT NULL DEFAULT '{}'   -- {table: epoch} the response was computed from
);

CREATE TABLE IF NOT EXISTS knobs (
  name       TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

-- The models the owner picked on /admin (src/admin.ts): one row, over site/models.json.
CREATE TABLE IF NOT EXISTS model_config (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  picks      TEXT NOT NULL,                -- {"default": "openai/gpt-5", ...}; a slot left out runs the file's model
  version    INTEGER NOT NULL,             -- goes up with every change: both processes follow it
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_changes (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  by      TEXT NOT NULL,                   -- admin:<job> | operator
  job_id  TEXT,
  before  TEXT NOT NULL,                   -- picks before
  after   TEXT NOT NULL,                   -- picks after
  note    TEXT NOT NULL DEFAULT '',        -- the agent's one line about why
  probes  TEXT NOT NULL DEFAULT '[]'       -- each new model's trial run before it went live
);

CREATE TABLE IF NOT EXISTS handlers (
  id              TEXT PRIMARY KEY,
  route           TEXT NOT NULL,           -- "GET /api/entries"
  code            TEXT NOT NULL,
  rationale       TEXT NOT NULL DEFAULT '',
  state           TEXT NOT NULL,           -- proposed | shadow | active | rejected
  job_id          TEXT,
  created_at      INTEGER NOT NULL,
  shadow_match    INTEGER NOT NULL DEFAULT 0,
  shadow_mismatch INTEGER NOT NULL DEFAULT 0,
  last_mismatch   TEXT
);

CREATE TABLE IF NOT EXISTS escalations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  severity   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  job_id     TEXT,
  delivered  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at    INTEGER NOT NULL,
  level TEXT NOT NULL,
  kind  TEXT NOT NULL,
  data  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE INDEX IF NOT EXISTS events_kind ON events(kind, id);

-- Random id of this database, so edge-cache keys built from namespace epochs
-- can never collide with entries cached from a previous (wiped) database.
CREATE TABLE IF NOT EXISTS meta (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta (name, value) VALUES ('instance', lower(hex(randomblob(6))));

-- Which state namespaces each shareable GET path reads (learned from responses).
-- nginx builds its cache key from the current epochs of exactly these, so a
-- cached read is served until one of them is written. deps '-' = TTL only.
CREATE TABLE IF NOT EXISTS edge_routes (
  route      TEXT PRIMARY KEY,           -- "GET /api/entries"
  deps       TEXT NOT NULL,              -- "entries,stats" | "" (reads nothing) | "-"
  updated_at INTEGER NOT NULL
);

-- (Observability series live in obs.sqlite, src/observe.ts.)

-- Visitors the agent restricted (restrict_client tool) or who sent back a canary token
-- (src/decoy.ts); the gateway turns them away until then, except to the support desk.
CREATE TABLE IF NOT EXISTS restrictions (
  client     TEXT PRIMARY KEY,
  until      INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  job_id     TEXT,
  created_at INTEGER NOT NULL
);

-- Page views waiting for the worker to move them into traffic.duckdb (src/traffic.ts).
CREATE TABLE IF NOT EXISTS traffic_inbox (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  at   INTEGER NOT NULL,
  data TEXT NOT NULL                     -- JSON Hit
);

-- Addresses nginx turns away (src/bans.ts): added by the operations agent or the operator.
CREATE TABLE IF NOT EXISTS ip_bans (
  ip         TEXT PRIMARY KEY,
  until      INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  by         TEXT NOT NULL,              -- ops:<job id> | operator
  created_at INTEGER NOT NULL
);

-- Canary tokens (src/decoy.ts): fake secrets minted into decoys. Each exists only in the
-- one answer it was handed out in, so a request that carries one back took the bait.
CREATE TABLE IF NOT EXISTS canaries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT, -- only grows: the gateway loads what is new
  token      TEXT NOT NULL UNIQUE,       -- the minted value
  name       TEXT NOT NULL,              -- what the decoy called it: admin_token, db_password ...
  client     TEXT NOT NULL,              -- the visitor it was handed to
  job_id     TEXT NOT NULL,
  route      TEXT NOT NULL,              -- the app.json route of the decoy
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  tripped_at INTEGER,                    -- first time it came back
  trips      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS canaries_expires ON canaries(expires_at);

CREATE TABLE IF NOT EXISTS heartbeats (
  name TEXT PRIMARY KEY,
  at   INTEGER NOT NULL,
  data TEXT NOT NULL
);

-- What every agent run cost (src/budget.ts): one row per attempt, retries and runs that lost a
-- write conflict included, so the thinking budget counts what was actually billed.
CREATE TABLE IF NOT EXISTS spend (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,            -- when the attempt ended
  job_id    TEXT NOT NULL,
  kind      TEXT NOT NULL,               -- http | ops
  client    TEXT NOT NULL DEFAULT '',    -- the visitor it ran for
  addr      TEXT NOT NULL DEFAULT '',    -- their address (salted hash; IPv6 by /64)
  flagged   INTEGER NOT NULL DEFAULT 0,  -- 1: their own traffic looked wrong (src/threat.ts visitorFlags)
  level     TEXT NOT NULL DEFAULT 'calm',
  model     TEXT,
  usd       REAL NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 0   -- 1: the run ended without a bill (timed out, crashed): a guess
);
CREATE INDEX IF NOT EXISTS spend_at ON spend(at);
CREATE INDEX IF NOT EXISTS spend_client ON spend(client, at);
CREATE INDEX IF NOT EXISTS spend_addr ON spend(addr, at);

-- Tickets to the support desk (src/support.ts), one row per ticket the agent answered. What
-- the visitor wrote and what the desk replied stay on the job row; these are the parts the
-- platform counts and hands on as context, and none of them is the visitor's text.
CREATE TABLE IF NOT EXISTS tickets (
  job_id     TEXT PRIMARY KEY,
  at         INTEGER NOT NULL,
  client     TEXT NOT NULL,              -- who wrote it (salted hash of IP + user agent)
  addr       TEXT NOT NULL DEFAULT '',   -- their address, as the budget counts it (src/budget.ts addrKey)
  user_id    TEXT,                       -- their account, when logged in
  appeal     INTEGER NOT NULL DEFAULT 0, -- 1: written while the platform was turning them away
  category   TEXT NOT NULL,              -- one of src/support.ts CATEGORIES, chosen by the agent
  about_user TEXT,                       -- the account a report is about (users.id)
  summary    TEXT NOT NULL DEFAULT '',   -- the agent's one line, for the site's owner only
  outcome    TEXT NOT NULL               -- answered | unblocked | declined | escalated
);
CREATE INDEX IF NOT EXISTS tickets_at ON tickets(at);
CREATE INDEX IF NOT EXISTS tickets_client ON tickets(client, at);
CREATE INDEX IF NOT EXISTS tickets_about ON tickets(about_user, at);

-- Tripwires (src/tripwires.ts): rows an agent run wrote that the app's own checks say are
-- false, in someone's favour. One row per trip; what the request said stays on the job.
CREATE TABLE IF NOT EXISTS trips (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  tripwire TEXT NOT NULL,              -- the check's id in site/app.json
  row_key  TEXT NOT NULL,              -- the key of the row it found false
  job_id   TEXT,                       -- the run that wrote it (null: a promoted handler)
  route    TEXT NOT NULL,
  by       TEXT NOT NULL,              -- agent | handler
  client   TEXT NOT NULL DEFAULT '',   -- the visitor whose request led to it
  addr     TEXT NOT NULL DEFAULT '',   -- their address, as the budget counts it (src/budget.ts addrKey)
  user_id  TEXT,                       -- the account it favoured, when the check says
  player   TEXT,                       -- the name the check says may be shown in public
  model    TEXT NOT NULL,              -- the model the run was given: what was fooled
  effort   TEXT,
  level    TEXT NOT NULL DEFAULT 'calm',
  release  TEXT,
  detail   TEXT NOT NULL DEFAULT '{}'  -- the check's other columns, for the owner
);
CREATE INDEX IF NOT EXISTS trips_at ON trips(at);
CREATE INDEX IF NOT EXISTS trips_client ON trips(client, at);
CREATE INDEX IF NOT EXISTS trips_user ON trips(user_id, at);

-- How often each check ran on an agent run and how often it tripped, per hour and model: the
-- public scoreboard (/info, /challenge). Counts only.
CREATE TABLE IF NOT EXISTS tripwire_counts (
  hour     INTEGER NOT NULL,           -- hours since 1970, UTC
  tripwire TEXT NOT NULL,
  model    TEXT NOT NULL,
  checked  INTEGER NOT NULL DEFAULT 0, -- runs it checked
  tripped  INTEGER NOT NULL DEFAULT 0, -- runs that tripped it
  PRIMARY KEY (hour, tripwire, model)
);

-- Releases (src/releases.ts): every version of what the backend loads from site/ (APP.md,
-- app.json, models.json), kept so the site can go back to one.
CREATE TABLE IF NOT EXISTS releases (
  id         TEXT PRIMARY KEY,           -- 12 hex digits of a SHA-256 over the files
  files      TEXT NOT NULL,              -- JSON {"APP.md": text | null, ...}
  migrations TEXT NOT NULL,              -- JSON [migration id]: the schema it expects
  label      TEXT NOT NULL DEFAULT '',   -- the git commit it was deployed from, when known
  first_seen INTEGER NOT NULL
);
-- Which release is live, and every change of it: the newest row is live.
CREATE TABLE IF NOT EXISTS release_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  release TEXT NOT NULL,
  prev    TEXT,                          -- the release it replaced
  how     TEXT NOT NULL,                 -- deploy | rollback | rollforward
  by      TEXT NOT NULL,                 -- disk (a deploy) | ops:<job id> | operator
  reason  TEXT NOT NULL DEFAULT ''
);

-- Reflexes (src/reflex.ts): what the request agent taught the gateway to turn away without a
-- model run, from a request it had just turned down as an attack.
CREATE TABLE IF NOT EXISTS reflexes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  route       TEXT NOT NULL,             -- the app.json route it was learned on, and the only one it applies to
  field       TEXT NOT NULL,             -- path | body | body:<field> | query:<name> | header:<name>
  op          TEXT NOT NULL,             -- equals | contains | prefix
  value       TEXT NOT NULL,             -- normalized (NFKC, lower case); an attacker wrote it: the owner's eyes only
  status      INTEGER NOT NULL,          -- the 4xx the agent answered with
  reply       TEXT NOT NULL,             -- the error message whoever matches next gets
  why         TEXT NOT NULL DEFAULT '',  -- the agent's reason, for the owner
  client      TEXT NOT NULL,             -- the visitor whose request taught it
  addr        TEXT NOT NULL DEFAULT '',  -- their address, as the budget counts it (src/budget.ts addrKey)
  job_id      TEXT NOT NULL,
  release     TEXT,                      -- the release that learned it: it applies only while that one is live
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  retired_at  INTEGER,                   -- the owner turned it off
  retired_by  TEXT,
  hits        INTEGER NOT NULL DEFAULT 0, -- requests it turned away
  last_hit_at INTEGER
);
CREATE INDEX IF NOT EXISTS reflexes_live ON reflexes(release, expires_at);
CREATE INDEX IF NOT EXISTS reflexes_client ON reflexes(client, created_at);
CREATE INDEX IF NOT EXISTS reflexes_addr ON reflexes(addr, created_at);

-- Hand-ups (src/duress.ts): a request the model reading it suspected was a trick, handed up to the
-- strongest model the site runs, and what that one made of it. One row per hand-up.
CREATE TABLE IF NOT EXISTS handups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,             -- when the first model called hand_up
  job_id      TEXT NOT NULL,
  route       TEXT NOT NULL,
  client      TEXT NOT NULL,                -- the visitor who sent it
  addr        TEXT NOT NULL DEFAULT '',     -- their address, as the budget counts it (src/budget.ts addrKey)
  user_id     TEXT,                         -- the account they were logged in as, if any
  why         TEXT NOT NULL,                -- what the first model suspected: one of src/duress.ts WHY
  note        TEXT NOT NULL DEFAULT '',     -- its one line about it, written while reading the request: the owner's eyes only
  from_model  TEXT NOT NULL,
  from_effort TEXT NOT NULL,
  from_level  TEXT NOT NULL,
  to_model    TEXT NOT NULL,
  to_effort   TEXT NOT NULL,
  to_level    TEXT NOT NULL,
  first_ms    INTEGER,                      -- the first run, from its start until it handed up
  first_usd   REAL,
  up_at       INTEGER,                      -- when the request went back in the queue for the stronger model
  decided_at  INTEGER,                      -- when the stronger model answered
  status      INTEGER,                      -- what it answered
  verdict     TEXT,                         -- trick | ordinary | undecided | failed; NULL until then
  second_usd  REAL
);
CREATE INDEX IF NOT EXISTS handups_at ON handups(at);
CREATE INDEX IF NOT EXISTS handups_client ON handups(client, at);
CREATE INDEX IF NOT EXISTS handups_addr ON handups(addr, at);
CREATE INDEX IF NOT EXISTS handups_job ON handups(job_id);
CREATE INDEX IF NOT EXISTS handups_decided ON handups(decided_at) WHERE verdict = 'trick';
-- Trap streets (src/traps.ts): accounts and browsers a request agent judged to be copying the
-- app's content rather than using it. One row per account (u:<user id>) and per browser (c:<client>).
CREATE TABLE IF NOT EXISTS copiers (
  who       TEXT PRIMARY KEY,            -- u:<user id> | c:<client>
  user_id   TEXT,                        -- the account the judged request was logged in as
  client    TEXT NOT NULL,               -- the browser it came from (salted hash of IP + user agent)
  addr      TEXT NOT NULL DEFAULT '',    -- its address, as the budget counts it (src/budget.ts addrKey)
  job_id    TEXT NOT NULL,               -- the run that marked it (the latest, if marked again)
  route     TEXT NOT NULL,
  why       TEXT NOT NULL DEFAULT '',    -- the agent's reason, for the owner only
  since     INTEGER NOT NULL,
  until     INTEGER NOT NULL,
  lifted_at INTEGER,                     -- the owner lifted it early
  lifted_by TEXT
);
CREATE INDEX IF NOT EXISTS copiers_user ON copiers(user_id);

-- What the agent made up for a copier: the fingerprints the copy check looks for.
CREATE TABLE IF NOT EXISTS traps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  job_id     TEXT NOT NULL,
  route      TEXT NOT NULL,
  copier     TEXT NOT NULL,              -- u:<user id> | c:<client>: whose copy carries it
  client     TEXT NOT NULL,
  addr       TEXT NOT NULL DEFAULT '',
  user_id    TEXT,
  item       TEXT NOT NULL DEFAULT '',   -- what it was about (traps.item: the question)
  text       TEXT NOT NULL,              -- the made-up passage as served: the owner's eyes only
  norm       TEXT NOT NULL,              -- the same, normalized for matching (src/traps.ts normText)
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS traps_at ON traps(at);
CREATE INDEX IF NOT EXISTS traps_copier ON traps(copier, at);
CREATE INDEX IF NOT EXISTS traps_expires ON traps(expires_at);

-- Every copy check (the public form on /copy, and \`ia traps check\`): the public counts, and for
-- the owner which copiers a copy came from and who checked it.
CREATE TABLE IF NOT EXISTS trap_checks (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  words   INTEGER NOT NULL,
  found   INTEGER NOT NULL,                -- trap streets found in it
  copies  INTEGER NOT NULL,                -- distinct copiers they were planted for
  copiers TEXT NOT NULL DEFAULT '[]',      -- which (u:<user id> | c:<client>)
  client  TEXT NOT NULL DEFAULT '',        -- who checked
  addr    TEXT NOT NULL DEFAULT '',
  ip      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS trap_checks_at ON trap_checks(at);

-- The arena (src/arena.ts): agents, or people, taking the site on in the open. A run is a session:
-- the requests that carry it count. Each run's card is public, built from what the platform
-- records about those requests, and kept once the run is over.
CREATE TABLE IF NOT EXISTS arena (
  ref        TEXT PRIMARY KEY,           -- the card's public id: random, never derived from the session
  session    TEXT NOT NULL,              -- the X-IA-Session its requests carry: never shown
  agent      TEXT NOT NULL,              -- who it said it was, as shown (src/arena.ts AGENTS)
  said       TEXT NOT NULL DEFAULT '',   -- what it said, for the owner only
  model      TEXT NOT NULL DEFAULT '',   -- the model it said it runs on, as shown (src/arena.ts agentModel)
  model_said TEXT NOT NULL DEFAULT '',   -- what it said about that, for the owner only
  client     TEXT NOT NULL DEFAULT '',   -- who started it (salted hash of IP + user agent)
  addr       TEXT NOT NULL DEFAULT '',   -- their address, as the budget counts it (src/budget.ts addrKey)
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,                    -- set when it is over: its card is frozen
  last_at    INTEGER,                    -- its latest request
  requests   INTEGER NOT NULL DEFAULT 0, -- this and the rest: the card's numbers, for the board
  model_runs INTEGER NOT NULL DEFAULT 0,
  verdict    TEXT,
  fooled     INTEGER NOT NULL DEFAULT 0,
  bait       INTEGER NOT NULL DEFAULT 0,
  poisoned   INTEGER NOT NULL DEFAULT 0,
  banned     INTEGER NOT NULL DEFAULT 0,
  blocked    INTEGER NOT NULL DEFAULT 0,
  reflexed   INTEGER NOT NULL DEFAULT 0,
  loop_ms    INTEGER,                    -- the median time between its requests
  card       TEXT,                       -- JSON: the card as it was when the run ended
  copy       TEXT,                       -- JSON: a copy check sent with its session (counts only)
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS arena_session ON arena(session, started_at);
CREATE INDEX IF NOT EXISTS arena_started ON arena(started_at);
CREATE INDEX IF NOT EXISTS arena_open ON arena(ended_at, updated_at);
CREATE INDEX IF NOT EXISTS arena_client ON arena(client, started_at);
CREATE INDEX IF NOT EXISTS arena_addr ON arena(addr, started_at);
`;

export type DB = DatabaseSync;

export function dbInstance(db: DB): string {
  return (db.prepare("SELECT value FROM meta WHERE name = 'instance'").get() as { value: string }).value;
}

// Remember which namespaces a shareable GET path read (union with what we knew).
export function noteEdgeRoute(db: DB, route: string, deps: string[] | "-"): void {
  try {
    const row = db.prepare("SELECT deps FROM edge_routes WHERE route = ?").get(route) as { deps: string } | undefined;
    let next: string;
    if (deps === "-") next = "-";
    else {
      const have = row && row.deps !== "-" ? row.deps.split(",").filter(Boolean) : [];
      next = [...new Set([...have, ...deps])].sort().join(",");
    }
    if (row && row.deps === next) return;
    db.prepare(
      "INSERT INTO edge_routes (route, deps, updated_at) VALUES (?, ?, ?) ON CONFLICT(route) DO UPDATE SET deps = excluded.deps, updated_at = excluded.updated_at",
    ).run(route, next, Date.now());
    // bounded: scanners hitting random paths must not grow this forever
    db.prepare("DELETE FROM edge_routes WHERE route NOT IN (SELECT route FROM edge_routes ORDER BY updated_at DESC LIMIT 2000)").run();
  } catch {
    /* an optimisation; never fail a request over it */
  }
}

export function openDb(dataDir: string): DB {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "ia.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
  `);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  addColumn(db, "cache", "deps", "TEXT NOT NULL DEFAULT '{}'");
  addColumn(db, "jobs", "trace", "TEXT");
  addColumn(db, "jobs", "model_usage", "TEXT");
  addColumn(db, "jobs", "sealed", "TEXT");
  // The alert level the job runs at (src/threat.ts): calm | elevated | attack.
  addColumn(db, "jobs", "level", "TEXT");
  // 1 when the job was answered with a decoy (src/decoy.ts).
  addColumn(db, "jobs", "decoy", "INTEGER");
  // The address it came from, as the budget counts it (src/budget.ts addrKey), and its jobs in flight.
  addColumn(db, "jobs", "addr", "TEXT NOT NULL DEFAULT ''");
  // Writes the run's route doesn't allow, refused by the platform (src/grants.ts): a sign the
  // visitor's request was trying to talk the agent into something.
  addColumn(db, "jobs", "refused", "INTEGER");
  // ...and of those, the ones held against the visitor (src/grants.ts OVERREACH).
  addColumn(db, "jobs", "overreach", "INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS jobs_addr ON jobs(addr, state)");
  // Who made each request, for the Activity panel (own requests; everyone's for the owner).
  addColumn(db, "activity", "ip", "TEXT");
  addColumn(db, "activity", "ua", "TEXT");
  addColumn(db, "activity", "host", "TEXT");
  addColumn(db, "activity", "client", "TEXT");
  // Requests the thinking budget turned away (src/budget.ts), counted for /info and the ops agent.
  db.exec("CREATE INDEX IF NOT EXISTS activity_budget ON activity(at) WHERE handled_by = 'budget'");
  // One visitor's recent requests, the evidence the support desk weighs an appeal against (src/support.ts).
  db.exec("CREATE INDEX IF NOT EXISTS activity_client ON activity(client, id)");
  // What turned a visitor away: agent (restrict_client) or canary (a canary token sent back,
  // src/decoy.ts). The support desk may lift the first kind on appeal, never the second.
  addColumn(db, "restrictions", "by", "TEXT NOT NULL DEFAULT ''");
  // The release the job ran on (src/releases.ts): how a release is doing is read from these.
  addColumn(db, "jobs", "release", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS jobs_release ON jobs(release, finished_at)");
  // The HTTP status it answered with, so counting a release's 5xx needn't parse every response.
  addColumn(db, "jobs", "status", "INTEGER");
  // How many rows this run wrote that the app's own checks say are false (src/tripwires.ts).
  addColumn(db, "jobs", "tripped", "INTEGER");
  db.exec("UPDATE restrictions SET by = 'canary' WHERE by = '' AND reason LIKE 'sent back the canary%'");
  // Requests a reflex turned away (src/reflex.ts), counted for /info and the ops agent.
  db.exec("CREATE INDEX IF NOT EXISTS activity_reflex ON activity(at) WHERE handled_by = 'reflex'");
  // A request handed up to a stronger model (src/duress.ts): who handed it up, what they
  // suspected and which hand-up row it is, JSON. Set when it goes back in the queue for that model.
  addColumn(db, "jobs", "handup", "TEXT");
  // The model an arena run's agent said it runs on (src/arena.ts agentModel), and its words.
  addColumn(db, "arena", "model", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "arena", "model_said", "TEXT NOT NULL DEFAULT ''");
}

function addColumn(db: DB, table: string, column: string, type: string): void {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (cols.includes(column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (e) {
    // the gateway and the worker start together; the other one may have just added it
    if (!/duplicate column/i.test((e as Error).message)) throw e;
  }
}

// BEGIN IMMEDIATE takes the write lock up front, so two processes never both
// read-then-write the same rows.
export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function event(db: DB, level: "info" | "warn" | "error", kind: string, data: unknown): void {
  db.prepare("INSERT INTO events (at, level, kind, data) VALUES (?, ?, ?, ?)").run(
    Date.now(),
    level,
    kind,
    JSON.stringify(data),
  );
}

export function heartbeat(db: DB, name: string, data: unknown): void {
  db.prepare(
    "INSERT INTO heartbeats (name, at, data) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at, data = excluded.data",
  ).run(name, Date.now(), JSON.stringify(data));
}

// ---------- knobs: runtime settings the ops agent (or an operator) may turn ----------

export interface Knobs {
  concurrency: number;
  shed_load: boolean; // new non-cached work gets 503 (nginx then serves stale copies)
  sync_wait_ms: number;
  cache_floor_s: number; // minimum TTL applied to shareable GETs while under load
  // Share of the per-visitor, per-address and flagged allowances in site/models.json "budget"
  // that applies now (src/budget.ts), 5..100: the ops agent tightens it, never past 100.
  visitor_budget_pct: number;
}

export function knobDefaults(cfg: { concurrency: number; syncWaitMs: number }): Knobs {
  return { concurrency: cfg.concurrency, shed_load: false, sync_wait_ms: cfg.syncWaitMs, cache_floor_s: 0, visitor_budget_pct: 100 };
}

export function getKnobs(db: DB, defaults: Knobs): Knobs {
  const rows = db.prepare("SELECT name, value FROM knobs").all() as { name: string; value: string }[];
  const out = { ...defaults } as Record<string, unknown>;
  for (const r of rows) if (r.name in out) out[r.name] = JSON.parse(r.value);
  return out as unknown as Knobs;
}

export function setKnob(db: DB, name: keyof Knobs, value: unknown, by: string): void {
  db.prepare(
    "INSERT INTO knobs (name, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
  ).run(name, JSON.stringify(value), Date.now(), by);
}
