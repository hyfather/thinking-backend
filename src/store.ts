import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Refusal, WriteGuard } from "./grants.ts";
import { log } from "./log.ts";
import { type CheckResult, compare, runCheck, targetsOf, type TripwireConfig } from "./tripwires.ts";

// The app's own database: real tables the agent reads with SQL and writes
// row by row. A separate SQLite file (app.sqlite) from the platform's queue and
// caches, so the agent can't reach jobs, knobs or restrictions, and the app's
// data can be backed up, exported or moved on its own.
//
// Schema: site/migrations/NNN_name.sql (or .mjs for data transforms), applied
// in order at start-up and on reload; the agent's system prompt is rebuilt from
// the live schema, so changing the app's data model is "add a migration".
//
// Each agent run (or compiled handler) works in a Txn:
//   - db_query: read-only SQL on committed data. An authorizer enforces
//     read-only and records which tables were read (for cache coherence).
//   - db_get: one row by primary key. The row is remembered; if it changed by
//     the time the run commits, the run is repeated (optimistic concurrency).
//   - db_insert / db_update / db_delete / db_increment: buffered, applied in one
//     transaction only if the run answers < 500. Increments commute, so
//     counters never cause conflicts.
//   - each write is first checked against what the run's route may write (its
//     grant, src/grants.ts): tables, columns, how many rows, and whose.
//   - the app's own checks (tripwires, src/tripwires.ts) run in the commit, on each row the
//     run wrote, before and after its writes: a row it made false is reported, not refused.
// Every committed write bumps an epoch per table; caches (gateway, nginx edge)
// key on the epochs of the tables a response read.

export class StoreError extends Error {}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_ROWS = 500;

// sqlite3 authorizer action codes we allow on the query connection
const SQLITE_READ = 20, SQLITE_SELECT = 21, SQLITE_FUNCTION = 31, SQLITE_RECURSIVE = 33;
const SQLITE_OK = 0, SQLITE_DENY = 1, SQLITE_IGNORE = 2;

export interface TableInfo {
  name: string;
  pk: string;
  pkType: string;
  columns: { name: string; type: string; notnull: boolean; dflt: string | null }[];
  sql: string;
}

type Row = Record<string, unknown>;

export interface Migration {
  id: string; // "001_quiz"
  file: string;
}

export class AppStore {
  readonly file: string;
  readonly instance: string;
  private w: DatabaseSync; // writes (commits, migrations)
  private r: DatabaseSync; // reads; agent queries run here under an authorizer
  private tables = new Map<string, TableInfo>();
  private schemaText = "";
  private migrationsDir: string;

  private constructor(dataDir: string, siteDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "app.sqlite");
    this.migrationsDir = path.join(siteDir, "migrations");
    this.w = new DatabaseSync(this.file);
    this.w.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS _epochs (tbl TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS _meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO _meta (name, value) VALUES ('instance', lower(hex(randomblob(6))));
    `);
    this.r = new DatabaseSync(this.file, { readOnly: true });
    this.r.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
    this.instance = (this.w.prepare("SELECT value FROM _meta WHERE name = 'instance'").get() as { value: string }).value;
  }

  // Opens the store and applies pending migrations. `legacy` (the platform DB)
  // is handed to .mjs migrations so they can import older data.
  static async open(dataDir: string, siteDir: string, legacy?: DatabaseSync): Promise<AppStore> {
    const s = new AppStore(dataDir, siteDir);
    await s.migrate(legacy);
    return s;
  }

  // ---------------------------------------------------------------- migrations
  pendingMigrations(): Migration[] {
    if (!existsSync(this.migrationsDir)) return [];
    const done = new Set((this.w.prepare("SELECT id FROM _migrations").all() as { id: string }[]).map((r) => r.id));
    return readdirSync(this.migrationsDir)
      .filter((f) => /^\d{3,}_[\w-]+\.(sql|mjs)$/.test(f))
      .sort()
      .map((f) => ({ id: f.replace(/\.(sql|mjs)$/, ""), file: path.join(this.migrationsDir, f) }))
      .filter((m) => !done.has(m.id));
  }

  appliedMigrations(): { id: string; applied_at: number }[] {
    return this.w.prepare("SELECT id, applied_at FROM _migrations ORDER BY id").all() as { id: string; applied_at: number }[];
  }

  // Applies each pending migration in its own transaction. The gateway and the
  // worker both call this at start; BEGIN IMMEDIATE + re-check makes it run once.
  async migrate(legacy?: DatabaseSync): Promise<string[]> {
    const pending = this.pendingMigrations();
    const applied: string[] = [];
    for (const m of pending) {
      const up = m.file.endsWith(".mjs")
        ? ((await import(`${pathToFileURL(m.file).href}?v=${statSync(m.file).mtimeMs}`)).default as (db: DatabaseSync, ctx: object) => void)
        : null;
      const sql = up ? "" : readFileSync(m.file, "utf8");
      this.w.exec("BEGIN IMMEDIATE");
      try {
        if (this.w.prepare("SELECT 1 FROM _migrations WHERE id = ?").get(m.id)) {
          this.w.exec("ROLLBACK");
          continue; // the other process got there first
        }
        if (up) up(this.w, { legacy: legacy ?? null, log });
        else this.w.exec(sql);
        this.w.prepare("INSERT INTO _migrations (id, applied_at) VALUES (?, ?)").run(m.id, Date.now());
        // A schema change can change response formats: invalidate every cached answer.
        this.bumpAll();
        this.w.exec("COMMIT");
        applied.push(m.id);
        log.info("store.migrated", { migration: m.id });
      } catch (e) {
        this.w.exec("ROLLBACK");
        throw new Error(`migration ${path.basename(m.file)} failed: ${(e as Error).message}`);
      }
    }
    this.introspect();
    return applied;
  }

  private introspect(): void {
    this.tables.clear();
    const rows = this.r
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string; sql: string }[];
    const ddl: string[] = [];
    for (const t of rows) {
      const cols = this.r.prepare(`PRAGMA table_info(${t.name})`).all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[];
      const pks = cols.filter((c) => c.pk > 0);
      if (pks.length !== 1) {
        log.warn("store.table_without_single_pk", { table: t.name, note: "the agent can query it but not write to it" });
        continue;
      }
      this.tables.set(t.name, {
        name: t.name,
        pk: pks[0].name,
        pkType: (pks[0].type || "").toUpperCase(),
        columns: cols.map((c) => ({ name: c.name, type: c.type, notnull: !!c.notnull, dflt: c.dflt_value })),
        sql: t.sql,
      });
      ddl.push(t.sql.trim() + ";");
    }
    const idx = this.r
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name")
      .all() as { sql: string }[];
    for (const i of idx) ddl.push(i.sql.trim() + ";");
    this.schemaText = ddl.join("\n");
  }

  // The app's schema as DDL, for the agent's system prompt (stable until the next migration).
  schema(): string {
    return this.schemaText;
  }

  table(name: string): TableInfo {
    const t = IDENT.test(name) ? this.tables.get(name) : undefined;
    if (!t) throw new StoreError(`unknown table "${name}" (tables: ${[...this.tables.keys()].join(", ") || "none"})`);
    return t;
  }

  tableNames(): string[] {
    return [...this.tables.keys()];
  }

  // The same as table(), or undefined for a table the agent can't write (src/grants.ts checks).
  tableInfo(name: string): TableInfo | undefined {
    return this.tables.get(name);
  }

  // ---------------------------------------------------------------- epochs
  // Every cached answer, here and at the edge, goes stale: the schema changed, or another
  // release (src/releases.ts) answers now.
  bumpAll(): void {
    this.w.exec(`INSERT INTO _epochs (tbl, epoch)
      SELECT name, 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'
      ON CONFLICT(tbl) DO UPDATE SET epoch = epoch + 1`);
  }

  allEpochs(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.r.prepare("SELECT tbl, epoch FROM _epochs").all() as { tbl: string; epoch: number }[]) out[r.tbl] = r.epoch;
    return out;
  }

  epochs(tables: string[]): Record<string, number> {
    const all = this.allEpochs();
    return Object.fromEntries(tables.map((t) => [t, all[t] ?? 0]));
  }

  globalEpoch(): number {
    return (this.r.prepare("SELECT COALESCE(SUM(epoch), 0) AS e FROM _epochs").get() as { e: number }).e;
  }

  // ---------------------------------------------------------------- reads
  // Read-only SQL. Returns rows and the tables it read (exactly, via the authorizer).
  // `trusted` (the platform's own tools, which answer yes or no) also sees hidden columns;
  // the agent gets NULL for them, however the query is written. `hidden`: the columns this
  // reader may not see (a route can hide more than the app does: site/app.json "hide").
  select(sql: string, params: unknown[] = [], limit = MAX_ROWS, trusted = false, hidden: Set<string> = this.hidden): { rows: Row[]; tables: string[]; truncated: boolean } {
    const tables = new Set<string>();
    let denied = "";
    const hide = !trusted && hidden.size > 0;
    const auth = (this.r as unknown as { setAuthorizer?: (fn: ((action: number, a: string | null, b: string | null) => number) | null) => void }).setAuthorizer?.bind(this.r);
    if (!auth && hide) throw new StoreError("this Node version cannot hide columns from queries; upgrade Node");
    if (!auth) {
      // Node without setAuthorizer: the connection is read-only (writes fail anyway);
      // dependencies are approximated by the table names that appear in the SQL.
      const words = new Set(sql.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []);
      for (const t of this.tableNames()) if (words.has(t.toLowerCase())) tables.add(t);
    }
    auth?.((action: number, a: string | null, b: string | null) => {
      if (action === SQLITE_READ) {
        if (a && !a.startsWith("sqlite_")) tables.add(a);
        return hide && a && b && hidden.has(`${a}.${b}`.toLowerCase()) ? SQLITE_IGNORE : SQLITE_OK;
      }
      if (action === SQLITE_SELECT || action === SQLITE_FUNCTION || action === SQLITE_RECURSIVE) return SQLITE_OK;
      denied ||= `action ${action}`;
      return SQLITE_DENY;
    });
    // The authorizer stays in place until the rows are read. Removing it expires the
    // prepared statement, and SQLite would compile it again while stepping, this time
    // with nobody to hide the hidden columns.
    const rows: Row[] = [];
    let truncated = false;
    try {
      let stmt;
      try {
        stmt = this.r.prepare(sql);
      } catch (e) {
        throw new StoreError(denied ? `only SELECT queries are allowed here (${denied})` : `SQL error: ${(e as Error).message}`);
      }
      for (const row of stmt.iterate(...(params.map(toSql) as never[]))) {
        if (rows.length >= limit) {
          truncated = true;
          break;
        }
        rows.push({ ...(row as Row) });
      }
    } finally {
      auth?.(null);
    }
    return { rows, tables: [...tables].filter((t) => !t.startsWith("_")), truncated };
  }

  getRow(table: string, id: unknown): Row | null {
    const t = this.table(table);
    const r = this.r.prepare(`SELECT * FROM "${t.name}" WHERE "${t.pk}" = ?`).get(toSql(id) as never);
    return r ? { ...(r as Row) } : null;
  }

  // Whether SQL compiles against the schema as a read: a tripwire's check (src/tripwires.ts),
  // tried when the app loads. Null when it does; else why not. Nothing is run.
  compileCheck(sql: string): string | null {
    const auth = (this.r as unknown as { setAuthorizer?: (fn: ((action: number) => number) | null) => void }).setAuthorizer?.bind(this.r);
    let denied = "";
    auth?.((action: number) => {
      if (action === SQLITE_READ || action === SQLITE_SELECT || action === SQLITE_FUNCTION || action === SQLITE_RECURSIVE) return SQLITE_OK;
      denied ||= `action ${action}`;
      return SQLITE_DENY;
    });
    try {
      this.r.prepare(sql);
      return null;
    } catch (e) {
      return denied ? "a check may only read" : (e as Error).message;
    } finally {
      auth?.(null);
    }
  }

  // ---------------------------------------------------------------- stats
  stats() {
    const tables = this.tableNames().map((name) => ({ name, rows: (this.r.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n }));
    let bytes = 0;
    for (const f of [this.file, this.file + "-wal"]) {
      try {
        bytes += statSync(f).size;
      } catch {}
    }
    const migrations = this.appliedMigrations();
    return { tables, bytes, migrations: migrations.length, last_migration: migrations[migrations.length - 1]?.id ?? null, pending: this.pendingMigrations().map((m) => m.id) };
  }

  // "table.column" (lower case) that only trusted code may read: app.json hidden_columns.
  hidden = new Set<string>();
  setHidden(columns: string[] | undefined): void {
    this.hidden = new Set((columns ?? []).map((c) => c.toLowerCase()));
  }
  mask(table: string, row: Row | null, hidden: Set<string> = this.hidden): Row | null {
    if (!row || !hidden.size) return row;
    const out = { ...row };
    for (const c of Object.keys(out)) if (hidden.has(`${table}.${c}`.toLowerCase())) out[c] = null;
    return out;
  }

  // `guard`: what this run's route may write (src/grants.ts); null = anything. `checks`: the
  // app's tripwires (src/tripwires.ts), run in the commit on the rows the run writes. `hide`:
  // columns this run's route reads as NULL, on top of the app's hidden ones.
  txn(readOnly = false, trusted = false, guard: WriteGuard | null = null, checks: TripwireConfig[] | null = null, hide: string[] | null = null): Txn {
    return new Txn(this, readOnly, trusted, guard, checks, hide);
  }

  // used by Txn.commit
  writeConn(): DatabaseSync {
    return this.w;
  }

  close(): void {
    this.r.close();
    this.w.close();
  }
}

// node:sqlite takes strings, numbers, bigints, buffers, null.
function toSql(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "object" && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

type Intent =
  | { op: "insert"; table: string; id: unknown; row: Row }
  | { op: "update"; table: string; id: unknown; patch: Row }
  | { op: "delete"; table: string; id: unknown }
  | { op: "increment"; table: string; id: unknown; column: string; by: number };

const rk = (table: string, id: unknown) => `${table}\u0000${String(id)}`;

export class Txn {
  private store: AppStore;
  readonly readOnly: boolean;
  private reads = new Map<string, { table: string; id: unknown; json: string | null }>();
  private seen = new Map<string, number>(); // table -> epoch when first touched
  private intents: Intent[] = [];
  private overlay = new Map<string, Row | null>(); // rows as this txn will leave them (null = deleted)

  private trusted: boolean; // may read hidden columns (nothing the agent calls is)
  private hidden: Set<string>; // what this run reads as NULL: the app's hidden columns and its route's
  private grant: WriteGuard | null; // what this run's route may write (src/grants.ts)
  // Writes the grant refused, in order: a run that tries one was asked to step outside
  // what its route does, by a confused model or by whoever talked it round.
  readonly refusals: Refusal[] = [];
  private checks: TripwireConfig[] | null; // the app's tripwires (src/tripwires.ts)
  // What the tripwires found when this run committed: rows it made false, and which checks ran.
  tripwires: CheckResult = { checked: [], trips: [], errors: [] };

  constructor(store: AppStore, readOnly: boolean, trusted = false, guard: WriteGuard | null = null, checks: TripwireConfig[] | null = null, hide: string[] | null = null) {
    this.store = store;
    this.readOnly = readOnly;
    this.trusted = trusted;
    this.hidden = hide?.length ? new Set([...store.hidden, ...hide.map((c) => c.toLowerCase())]) : store.hidden;
    this.grant = guard;
    this.checks = checks?.length ? checks : null;
  }

  private allow(no: Refusal | null): void {
    if (!no) return;
    this.refusals.push(no);
    throw new StoreError(no.text);
  }

  private touch(tables: string[]): void {
    const missing = tables.filter((t) => !this.seen.has(t));
    if (missing.length) for (const [t, e] of Object.entries(this.store.epochs(missing))) this.seen.set(t, e);
  }

  // Tables this run read, with the epochs it saw: what a cached copy depends on.
  get deps(): Record<string, number> {
    return Object.fromEntries(this.seen);
  }

  get dirty(): boolean {
    return this.intents.length > 0;
  }

  pendingWrites(): string[] {
    return this.intents.map((i) => `${i.op} ${i.table}/${String(i.id)}${i.op === "increment" ? `.${i.column} ${i.by >= 0 ? "+" : ""}${i.by}` : ""}`);
  }

  private guard(): void {
    if (this.readOnly) throw new StoreError("the database is read-only here");
  }

  query(sql: string, params: unknown[] = [], limit?: number) {
    const r = this.store.select(sql, params, limit, this.trusted, this.hidden);
    this.touch(r.tables);
    return r;
  }

  get(table: string, id: unknown): Row | null {
    const row = this.getRaw(table, id);
    return this.trusted ? row : this.store.mask(this.store.table(table).name, row, this.hidden);
  }

  // ---- for the platform's own tools (src/tools.ts), never for the agent ----
  // One stored value as it is, hidden or not: check_password compares a password against it
  // and tells the agent yes or no. Nothing read this way goes into a tool's result.
  secretOf(table: string, id: unknown, column: string): unknown {
    const t = this.store.table(table);
    if (!t.columns.some((c) => c.name === column)) throw new StoreError(`no column "${column}" in ${t.name}`);
    this.touch([t.name]);
    return this.store.getRow(t.name, id)?.[column] ?? null;
  }

  // The rows of a table whose hidden column holds `value`, newest first by `order`, as the
  // agent may see them (hidden columns NULL), and how many there are: db_match_sealed.
  matching(table: string, column: string, value: unknown, o: { order?: string; after?: unknown; limit?: number } = {}): { count: number; rows: Row[] } {
    const t = this.store.table(table);
    const col = (c: string) => {
      if (!t.columns.some((x) => x.name === c)) throw new StoreError(`no column "${c}" in ${t.name}`);
      return `"${c}"`;
    };
    const where = `${col(column)} = ?${o.order && o.after !== undefined ? ` AND ${col(o.order)} > ?` : ""}`;
    const params = [value, ...(o.order && o.after !== undefined ? [o.after] : [])];
    const count = Number(this.store.select(`SELECT COUNT(*) AS n FROM "${t.name}" WHERE ${where}`, params, 1, true).rows[0]?.n ?? 0);
    const rows = this.store.select(`SELECT * FROM "${t.name}" WHERE ${where} ORDER BY ${o.order ? col(o.order) : `"${t.pk}"`} DESC`, params, o.limit ?? 20, true).rows;
    this.touch([t.name]);
    return { count, rows: rows.map((r) => this.store.mask(t.name, r, this.hidden)!) };
  }

  // Whether this run itself inserted the row (start_session, for a new account).
  inserted(table: string, id: unknown): boolean {
    return this.intents.some((i) => i.op === "insert" && i.table === table && String(i.id) === String(id));
  }

  private getRaw(table: string, id: unknown): Row | null {
    const t = this.store.table(table);
    this.touch([t.name]);
    const k = rk(t.name, id);
    if (this.overlay.has(k)) return this.overlay.get(k) ? { ...this.overlay.get(k)! } : null;
    const row = this.store.getRow(t.name, id);
    if (!this.reads.has(k)) this.reads.set(k, { table: t.name, id, json: row ? JSON.stringify(row) : null });
    return this.applyIncrements(t.name, id, row);
  }

  private applyIncrements(table: string, id: unknown, row: Row | null): Row | null {
    const incs = this.intents.filter((i): i is Extract<Intent, { op: "increment" }> => i.op === "increment" && i.table === table && String(i.id) === String(id));
    if (!incs.length) return row;
    const t = this.store.table(table);
    const out: Row = row ? { ...row } : { [t.pk]: id };
    for (const i of incs) out[i.column] = Number(out[i.column] ?? 0) + i.by;
    return out;
  }

  private checkColumns(t: TableInfo, row: Row): void {
    const valid = new Set(t.columns.map((c) => c.name));
    const bad = Object.keys(row).filter((c) => !valid.has(c));
    if (bad.length) throw new StoreError(`unknown column(s) ${bad.join(", ")} in ${t.name} (columns: ${[...valid].join(", ")})`);
  }

  insert(table: string, row: Row): { id: unknown } {
    this.guard();
    const t = this.store.table(table);
    this.checkColumns(t, row);
    let id = row[t.pk];
    if (id === undefined || id === null || id === "") {
      if (!t.pkType.includes("TEXT")) throw new StoreError(`${t.name}.${t.pk} is required (only TEXT keys are generated)`);
      id = `${new Date().toISOString()}_${randomBytes(4).toString("hex")}`; // time-sortable
    }
    const full = { ...row, [t.pk]: id };
    const k = rk(t.name, id);
    const exists = this.overlay.has(k) ? this.overlay.get(k) !== null : this.store.getRow(t.name, id) !== null;
    if (exists) throw new StoreError(`${t.name} already has a row with ${t.pk} = ${String(id)}`);
    if (this.grant) this.allow(this.grant.insert(t, id, row));
    this.touch([t.name]);
    if (!this.reads.has(k) && !this.overlay.has(k)) this.reads.set(k, { table: t.name, id, json: null }); // must still be absent at commit
    this.intents.push({ op: "insert", table: t.name, id, row: full });
    const defaults: Row = {};
    for (const c of t.columns) if (!(c.name in full)) defaults[c.name] = null;
    this.overlay.set(k, { ...defaults, ...full });
    return { id };
  }

  update(table: string, id: unknown, patch: Row): { ok: true } {
    this.guard();
    const t = this.store.table(table);
    this.checkColumns(t, patch);
    if (t.pk in patch && String(patch[t.pk]) !== String(id)) throw new StoreError(`can't change the primary key (${t.pk})`);
    // A hidden column reads as null to the agent, so a null written back to one is that read
    // echoed (a whole row sent back with one field changed), not a change: it is left as it is.
    if (!this.trusted && this.hidden.size) {
      const kept = Object.entries(patch).filter(([c, v]) => !(v === null && this.hidden.has(`${t.name}.${c}`.toLowerCase())));
      if (kept.length !== Object.keys(patch).length) patch = Object.fromEntries(kept);
    }
    const raw = this.getRaw(t.name, id); // records the read: a concurrent change makes this run repeat
    if (!raw) throw new StoreError(`${t.name} has no row with ${t.pk} = ${String(id)}`);
    if (this.grant) this.allow(this.grant.update(t, raw, patch));
    const cur = this.trusted ? raw : this.store.mask(t.name, raw, this.hidden)!;
    this.intents.push({ op: "update", table: t.name, id, patch });
    this.overlay.set(rk(t.name, id), { ...cur, ...patch });
    return { ok: true };
  }

  delete(table: string, id: unknown): { ok: true } {
    this.guard();
    const t = this.store.table(table);
    const cur = this.getRaw(t.name, id);
    if (!cur) throw new StoreError(`${t.name} has no row with ${t.pk} = ${String(id)}`);
    if (this.grant) this.allow(this.grant.delete(t, cur));
    this.intents.push({ op: "delete", table: t.name, id });
    this.overlay.set(rk(t.name, id), null);
    return { ok: true };
  }

  // Commutative: applied as column = column + by at commit (creating the row if
  // needed), so concurrent runs never conflict over a counter.
  increment(table: string, id: unknown, column: string, by = 1): { ok: true } {
    this.guard();
    const t = this.store.table(table);
    this.checkColumns(t, { [column]: 0 });
    if (column === t.pk) throw new StoreError("can't increment the primary key");
    if (!Number.isFinite(by)) throw new StoreError("by must be a number");
    const k = rk(t.name, id);
    if (this.grant) {
      // The row as this run sees it, without recording a read (increments commute), and whether
      // it is stored yet: whose it is, and that it is still there, are checked again at commit.
      const stored = this.store.getRow(t.name, id);
      const cur = this.overlay.has(k) ? (this.overlay.get(k) ?? null) : stored;
      this.allow(this.grant.increment(t, id, column, by, cur, stored !== null));
    }
    this.touch([t.name]);
    this.intents.push({ op: "increment", table: t.name, id, column, by });
    if (this.overlay.has(k) && this.overlay.get(k)) {
      const o = this.overlay.get(k)!;
      o[column] = Number(o[column] ?? 0) + by;
    }
    return { ok: true };
  }

  // Null on success, or a description of the first row that changed under us.
  commit(): string | null {
    if (!this.intents.length) return null;
    const db = this.store.writeConn();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of this.reads.values()) {
        const t = this.store.table(r.table);
        const now = db.prepare(`SELECT * FROM "${t.name}" WHERE "${t.pk}" = ?`).get(toSql(r.id) as never);
        let json = now ? JSON.stringify({ ...(now as Row) }) : null;
        let seen = r.json;
        // Columns this run increments may change concurrently: increments commute, so ignore them.
        const inc = this.intents.filter((i) => i.op === "increment" && i.table === r.table && String(i.id) === String(r.id)).map((i) => (i as { column: string }).column);
        if (inc.length && json && seen) {
          const strip = (j: string) => {
            const o = JSON.parse(j) as Row;
            for (const c of inc) delete o[c];
            return JSON.stringify(o);
          };
          json = strip(json);
          seen = strip(seen);
        }
        if (json !== seen) {
          db.exec("ROLLBACK");
          return `${r.table}/${String(r.id)}`;
        }
      }
      // Rows this run counted in under a grant: still there if they were (an increment on a row
      // deleted since would create it), and still the player's on a table with an owner.
      // Otherwise run it again on fresh data, where the grant decides afresh.
      for (const o of this.grant?.counted ?? []) {
        const t = this.store.table(o.table);
        const now = db.prepare(`SELECT "${o.owner ?? t.pk}" AS o FROM "${t.name}" WHERE "${t.pk}" = ?`).get(toSql(o.id) as never) as { o: unknown } | undefined;
        if (now ? o.owner !== null && (now.o === null || String(now.o) !== this.grant!.userId) : o.stored) {
          db.exec("ROLLBACK");
          return `${o.table}/${String(o.id)}`;
        }
      }
      // Tripwires: each row this run writes to a checked table, as it stands before the writes.
      const targets = this.checks ? targetsOf(this.checks, this.intents) : [];
      const errors: CheckResult["errors"] = [];
      const before = targets.map((x) => runCheck(db, x.check, x.key, errors));
      const written = new Set<string>();
      for (const i of this.intents) {
        const t = this.store.table(i.table);
        written.add(t.name);
        if (i.op === "insert") {
          const cols = Object.keys(i.row);
          db.prepare(`INSERT INTO "${t.name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
            ...(cols.map((c) => toSql(i.row[c])) as never[]),
          );
        } else if (i.op === "update") {
          const cols = Object.keys(i.patch);
          if (cols.length)
            db.prepare(`UPDATE "${t.name}" SET ${cols.map((c) => `"${c}" = ?`).join(", ")} WHERE "${t.pk}" = ?`).run(
              ...([...cols.map((c) => toSql(i.patch[c])), toSql(i.id)] as never[]),
            );
        } else if (i.op === "delete") {
          db.prepare(`DELETE FROM "${t.name}" WHERE "${t.pk}" = ?`).run(toSql(i.id) as never);
        } else {
          // UPDATE first: an upsert would check the new row's NOT NULL columns before ON CONFLICT.
          const r = db.prepare(`UPDATE "${t.name}" SET "${i.column}" = COALESCE("${i.column}", 0) + ? WHERE "${t.pk}" = ?`).run(i.by, toSql(i.id) as never);
          if (Number(r.changes) === 0) db.prepare(`INSERT INTO "${t.name}" ("${t.pk}", "${i.column}") VALUES (?, ?)`).run(toSql(i.id) as never, i.by);
        }
      }
      // ...and after them, in the same transaction: a row that passed and now fails is a trip.
      // Reported once the commit stands; never a reason to refuse it.
      const result = targets.length ? compare(targets, before, targets.map((x) => runCheck(db, x.check, x.key, errors)), errors) : null;
      const bump = db.prepare("INSERT INTO _epochs (tbl, epoch) VALUES (?, 1) ON CONFLICT(tbl) DO UPDATE SET epoch = epoch + 1");
      for (const t of written) bump.run(t);
      db.exec("COMMIT");
      if (result) this.tripwires = result;
      return null;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw new StoreError(`commit failed: ${(e as Error).message}`);
    }
  }
}
