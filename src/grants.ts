import type { AppConfig, RouteConfig } from "./config.ts";
import { type DB, event } from "./db.ts";
import type { TableInfo } from "./store.ts";
import { trapColumn } from "./traps.ts";

// Blast radius: what the agent answering each route may write (site/app.json "writes").
//
// The model is the business logic, and a model can be talked into things. So each route
// says which tables its agent may write, which columns, how many rows, and whose:
//
//   "writes": {
//     "answers": { "owner": "user_id", "insert": "*", "rows": 1 },
//     "users":   { "owner": "id", "update": ["last_answer_at"], "increment": { "score": 1 } }
//   }
//
//   owner      the rows it writes must belong to the logged-in player: this column equals
//              request.user.id, on a new row and on an old one alike, and never changes.
//              Nobody logged in, nothing written.
//   insert     new rows, giving only these columns ("*": any). The rest take their defaults.
//   update     existing rows, changing only these columns ("*": any), or {column: "*" or the
//              values it may be set to}: {"status": ["suspect", "blocked"]} can flag a
//              player and never clear the flag.
//   increment  counters: these columns ("*" or a list: by any amount), or {column: most},
//              most being how far one request may move that column of one row, either way.
//   delete     true: it may remove rows.
//   rows       the most rows of this table one request may write, all operations together.
//
// The store enforces it below the model (src/store.ts, Txn), for the agent's write tools
// and promoted handlers alike, so a request that talks the agent round can only change
// what its route could have changed for whoever sent it. A value a grant leaves out is
// still accepted when it changes nothing: a column's own default on a new row, or the
// value a row already has. A route with no "writes" can't write at all, except in an
// app.json where no route says what it writes (one from before grants): there every route
// may write anything, as before, and the platform warns at start. "writes": "*" is the
// same for one route.

export type Cols = "*" | string[];
export type Value = string | number | null;
export interface TableGrant {
  owner?: string;
  insert?: Cols;
  update?: Cols | Record<string, "*" | Value[]>;
  increment?: Cols | Record<string, number>;
  delete?: boolean;
  rows?: number;
}
export type Writes = "*" | Record<string, TableGrant>;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KEYS = ["owner", "insert", "update", "increment", "delete", "rows"];
export const MAX_ROWS = 1000;

// ---------------------------------------------------------------- site/app.json

// The "writes" of routes[i], checked for shape (the schema is checked later: grantProblems).
export function checkWrites(v: unknown, at: string, p: string[]): void {
  if (v === undefined || v === "*") return;
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    p.push(`${at}: "*" or {"<table>": {...}}`);
    return;
  }
  for (const [table, g] of Object.entries(v as Record<string, unknown>)) {
    const t = `${at}.${table}`;
    if (!IDENT.test(table)) p.push(`${t}: not a table name`);
    if (!g || typeof g !== "object" || Array.isArray(g)) {
      p.push(`${t}: an object with ${KEYS.join(", ")}`);
      continue;
    }
    const o = g as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!KEYS.includes(k)) p.push(`${t}.${k}: unknown (${KEYS.join(", ")})`);
    const cols = (k: string) => {
      const c = o[k];
      if (c === undefined || c === "*") return;
      if (!Array.isArray(c) || !c.length || !c.every((x) => typeof x === "string" && IDENT.test(x))) p.push(`${t}.${k}: "*" or a list of column names`);
    };
    if (o.owner !== undefined && !(typeof o.owner === "string" && IDENT.test(o.owner))) p.push(`${t}.owner: a column name`);
    cols("insert");
    if (o.update !== undefined && o.update !== "*" && !Array.isArray(o.update)) {
      const up = o.update as Record<string, unknown>;
      if (!up || typeof up !== "object" || !Object.keys(up).length) p.push(`${t}.update: "*", a list of columns, or {"<column>": "*" or [the values it may be set to]}`);
      else
        for (const [c, v] of Object.entries(up)) {
          if (!IDENT.test(c)) p.push(`${t}.update.${c}: not a column name`);
          if (v !== "*" && !(Array.isArray(v) && v.length && v.every((x) => x === null || typeof x === "string" || (typeof x === "number" && Number.isFinite(x)))))
            p.push(`${t}.update.${c}: "*" or a list of the values it may be set to`);
        }
    } else cols("update");
    if (o.increment !== undefined && o.increment !== "*" && !Array.isArray(o.increment)) {
      const inc = o.increment as Record<string, unknown>;
      if (!inc || typeof inc !== "object" || !Object.keys(inc).length) p.push(`${t}.increment: "*", a list of columns, or {"<column>": most per request}`);
      else
        for (const [c, n] of Object.entries(inc)) {
          if (!IDENT.test(c)) p.push(`${t}.increment.${c}: not a column name`);
          if (!(typeof n === "number" && Number.isFinite(n) && n > 0)) p.push(`${t}.increment.${c}: the most one request may change it by, a number above 0`);
        }
    } else cols("increment");
    if (o.delete !== undefined && typeof o.delete !== "boolean") p.push(`${t}.delete: true or false`);
    if (o.rows !== undefined && !(Number.isInteger(o.rows) && (o.rows as number) >= 1 && (o.rows as number) <= MAX_ROWS)) p.push(`${t}.rows: integer 1..${MAX_ROWS}`);
    if (o.insert === undefined && o.update === undefined && o.increment === undefined && o.delete !== true) p.push(`${t}: grants nothing (give insert, update, increment or delete, or leave the table out)`);
  }
}

// An app.json where no route says what it writes is from before grants: every route may
// write anything, as it always could.
export const grantsOn = (app: AppConfig): boolean => app.routes.some((r) => r.writes !== undefined);

// What the agent on this route may write: "*" (anything), a grant, or null (nothing).
export function writesFor(app: AppConfig, route: RouteConfig | null): Writes | null {
  if (!grantsOn(app)) return "*";
  return route?.writes ?? null;
}

// Whether a route's grant lets its agent set this column, on a new row or an old one: the
// worker hashes a sealed password only for a route that could store the hash (src/auth.ts).
export function mayWrite(writes: Writes | null, table: string, column: string): boolean {
  if (writes === "*") return true;
  const g = writes?.[table];
  if (!g) return false;
  const has = (c: TableGrant["insert"] | TableGrant["update"]) => c === "*" || (Array.isArray(c) ? c.includes(column) : !!c && column in c);
  return has(g.insert) || has(g.update);
}

// Grants against the live schema: tables and columns that don't exist (a grant that names
// one never matches, so its route's writes would all be refused).
export function grantProblems(app: AppConfig, table: (name: string) => TableInfo | undefined): string[] {
  const p: string[] = [];
  if (!grantsOn(app)) {
    if (app.routes.length) p.push('no route in site/app.json says what it writes ("writes"), so every route may write every table: the grants are off');
    return p;
  }
  for (const r of app.routes) {
    if (!r.writes || r.writes === "*") continue;
    for (const [name, g] of Object.entries(r.writes)) {
      const t = table(name);
      if (!t) {
        p.push(`${r.match}: writes.${name}: no such table (or one without a single-column primary key, which the agent can't write)`);
        continue;
      }
      const have = new Set(t.columns.map((c) => c.name));
      const named = [
        ...(g.owner ? [g.owner] : []),
        ...(Array.isArray(g.insert) ? g.insert : []),
        ...(Array.isArray(g.update) ? g.update : g.update && g.update !== "*" ? Object.keys(g.update) : []),
        ...(Array.isArray(g.increment) ? g.increment : g.increment && g.increment !== "*" ? Object.keys(g.increment) : []),
      ];
      for (const c of new Set(named)) if (!have.has(c)) p.push(`${r.match}: writes.${name}: no column "${c}" in ${name}`);
    }
  }
  return p;
}

// ---------------------------------------------------------------- what /info shows

export interface GrantView {
  route: string;
  writes: "anything" | "nothing" | { table: string; own_rows: string | null; insert: Cols | null; update: Record<string, "*" | Value[]> | "*" | null; increment: Record<string, number | null> | "*" | null; delete: boolean; rows: number | null }[];
  thrown_away?: "support desk" | null; // a route whose writes the platform discards anyway
}

export function grantsView(app: AppConfig): GrantView[] {
  return app.routes.map((r) => {
    const w = writesFor(app, r);
    return {
      route: r.match,
      writes:
        w === "*" ? "anything"
        : !w || !Object.keys(w).length ? "nothing"
        : Object.entries(w).map(([table, g]) => ({
            table,
            own_rows: g.owner ?? null,
            insert: g.insert ?? null,
            update: g.update === undefined ? null : g.update === "*" ? "*" : Array.isArray(g.update) ? Object.fromEntries(g.update.map((c) => [c, "*" as const])) : g.update,
            increment: g.increment === undefined ? null : g.increment === "*" ? "*" : Array.isArray(g.increment) ? Object.fromEntries(g.increment.map((c) => [c, null])) : g.increment,
            delete: g.delete === true,
            rows: g.rows ?? null,
          })),
      ...(r.support ? { thrown_away: "support desk" as const } : {}),
    };
  });
}

// /info's Blast radius panel: what every route may write, what no agent can read, and the
// writes the platform refused in the last 24 hours. Routes, tables and counts, never who.
export function grantsSummary(db: DB, app: AppConfig, table: (name: string) => TableInfo | undefined, now = Date.now()) {
  const day = now - 86_400_000;
  const byRoute = db
    .prepare("SELECT route, COUNT(*) AS runs, SUM(refused) AS writes FROM jobs WHERE refused > 0 AND created_at > ? GROUP BY route ORDER BY writes DESC")
    .all(day) as { route: string; runs: number; writes: number }[];
  const recent = (db.prepare("SELECT at, data FROM events WHERE kind = 'grant.refused' AND at > ? ORDER BY id DESC LIMIT 8").all(day) as { at: number; data: string }[]).map((e) => {
    let d: { route?: unknown; n?: unknown; by?: unknown; refused?: { op?: unknown; table?: unknown; why?: unknown }[] } = {};
    try {
      d = JSON.parse(e.data);
    } catch {}
    const first = Array.isArray(d.refused) ? d.refused[0] : undefined;
    return { at: e.at, route: String(d.route ?? ""), by: d.by === "handler" ? "handler" : "agent", n: Number(d.n) || 1, op: String(first?.op ?? ""), table: String(first?.table ?? ""), why: String(first?.why ?? "") };
  });
  const sum = (k: "runs" | "writes") => byRoute.reduce((n, r) => n + r[k], 0);
  return {
    enabled: grantsOn(app),
    routes: grantsView(app),
    hidden: app.hidden_columns ?? [],
    problems: grantProblems(app, table),
    refused_24h: {
      writes: sum("writes"),
      runs: sum("runs"),
      // visitors it was held against: flagged for the hour (src/threat.ts)
      flagged: (db.prepare("SELECT COUNT(DISTINCT client) AS n FROM jobs WHERE overreach > 0 AND created_at > ?").get(day) as { n: number }).n,
      by_route: byRoute.map(({ route, writes }) => ({ route, writes })),
    },
    recent,
  };
}

// ---------------------------------------------------------------- one run

type Row = Record<string, unknown>;

// Why a write was refused. `text` goes back to the model as the tool's error; the rest is
// what the platform keeps and counts (the ops agent sees the kinds, never the text, which
// names the player).
export type Op = "insert" | "update" | "delete" | "increment";
export interface Refusal {
  op: Op;
  table: string;
  why: "table" | "op" | "column" | "value" | "owner" | "login" | "rows" | "amount" | "trap";
  text: string;
}

// What the store checks before a write by this run, and again at commit for the rows it
// counted in without reading. Each method returns why a write is refused, or null.
export class WriteGuard {
  readonly route: string;
  private writes: Exclude<Writes, "*"> | null;
  private user: string | null;
  private rowsBy = new Map<string, Set<string>>(); // table -> rows written
  private moved = new Map<string, number>(); // table \0 id \0 column -> total increment
  // Rows counted in (db_increment), checked again at commit: still there if they were stored
  // (else the increment would create a row), and still the player's if the table has an owner.
  readonly counted: { table: string; id: unknown; owner: string | null; stored: boolean }[] = [];

  // The route's trap column (src/traps.ts), on a run the platform didn't pick for a trap street:
  // nothing may be stored in it, so only a trap street can leave a made-up answer on record.
  private closed: { table: string; column: string } | null;

  constructor(route: string, writes: Writes | null | undefined, user: string | null | undefined, closed: { table: string; column: string } | null = null) {
    if (writes === "*") throw new Error("WriteGuard: '*' needs no guard");
    this.route = route;
    this.writes = writes ?? null;
    this.user = user ?? null;
    this.closed = closed;
  }

  private trap(op: Op, t: TableInfo, cols: string[]): Refusal | null {
    const c = this.closed;
    if (!c || c.table.toLowerCase() !== t.name.toLowerCase() || !cols.some((x) => x.toLowerCase() === c.column.toLowerCase())) return null;
    return { op, table: t.name, why: "trap", text: `${this.route} may write ${t.name}.${c.column} only on a question the platform picked for a trap street, and this request isn't one` };
  }

  get userId(): string | null {
    return this.user;
  }

  private grant(op: Op, t: TableInfo): { g: TableGrant } | { no: Refusal } {
    const g = this.writes && Object.hasOwn(this.writes, t.name) ? this.writes[t.name] : undefined;
    if (g) return { g };
    const may = Object.keys(this.writes ?? {});
    return { no: { op, table: t.name, why: "table", text: may.length ? `${this.route} can't write to ${t.name} (it may write ${may.join(", ")})` : `${this.route} can't write to the database` } };
  }

  private mine(op: Op, t: TableInfo, g: TableGrant, row: Row | null): Refusal | null {
    if (!g.owner) return null;
    const verb = { insert: "add", update: "change", delete: "delete", increment: "count in" }[op];
    if (!this.user) return { op, table: t.name, why: "login", text: `${this.route} may only ${verb} ${t.name} rows of the logged-in player, and nobody is logged in` };
    if (!row || row[g.owner] === null || row[g.owner] === undefined || String(row[g.owner]) !== this.user)
      return { op, table: t.name, why: "owner", text: `${this.route} may only ${verb} ${t.name} rows whose ${g.owner} is the logged-in player (${this.user})` };
    return null;
  }

  private count(op: Op, t: TableInfo, g: TableGrant, id: unknown): Refusal | null {
    const seen = this.rowsBy.get(t.name) ?? new Set<string>();
    const k = String(id);
    if (g.rows !== undefined && !seen.has(k) && seen.size >= g.rows) return { op, table: t.name, why: "rows", text: `${this.route} may write at most ${g.rows} ${t.name} row${g.rows === 1 ? "" : "s"} per request` };
    seen.add(k);
    this.rowsBy.set(t.name, seen);
    return null;
  }

  // `given`: the columns the run gave (the primary key only if it chose one); `id`: the key the row gets.
  insert(t: TableInfo, id: unknown, given: Row): Refusal | null {
    const r = this.grant("insert", t);
    if ("no" in r) return r.no;
    const g = r.g;
    if (!g.insert) return { op: "insert", table: t.name, why: "op", text: `${this.route} can't add rows to ${t.name}` };
    const closed = this.trap("insert", t, Object.keys(given).filter((c) => given[c] !== null && given[c] !== undefined));
    if (closed) return closed;
    if (g.insert !== "*") {
      const bad = Object.keys(given).filter((c) => !g.insert!.includes(c) && !isDefault(t, c, given[c]));
      if (bad.length) return { op: "insert", table: t.name, why: "column", text: `${this.route} may not set ${bad.map((c) => `${t.name}.${c}`).join(", ")} on a new row (it may set ${g.insert.join(", ")}; the rest take their defaults)` };
    }
    return this.mine("insert", t, g, { ...given, [t.pk]: id }) ?? this.count("insert", t, g, id);
  }

  // `cur`: the row as this run would see it now.
  update(t: TableInfo, cur: Row, patch: Row): Refusal | null {
    const r = this.grant("update", t);
    if ("no" in r) return r.no;
    const g = r.g;
    if (!g.update) return { op: "update", table: t.name, why: "op", text: `${this.route} can't change ${t.name} rows` };
    const no = this.mine("update", t, g, cur);
    if (no) return no;
    const changed = Object.keys(patch).filter((c) => !same(patch[c], cur[c]));
    const closed = this.trap("update", t, changed);
    if (closed) return closed;
    if (g.owner && changed.includes(g.owner)) return { op: "update", table: t.name, why: "owner", text: `${this.route} can't change ${t.name}.${g.owner}: it says whose the row is` };
    const up = g.update;
    if (up !== "*") {
      const may = Array.isArray(up) ? up : Object.keys(up);
      const bad = changed.filter((c) => !may.includes(c));
      if (bad.length) return { op: "update", table: t.name, why: "column", text: `${this.route} may not change ${bad.map((c) => `${t.name}.${c}`).join(", ")} (it may change ${may.join(", ")})` };
      if (!Array.isArray(up))
        for (const c of changed) {
          const vals = up[c];
          if (vals !== "*" && !vals.some((x) => same(x, patch[c])))
            return { op: "update", table: t.name, why: "value", text: `${this.route} may set ${t.name}.${c} only to ${vals.map((x) => JSON.stringify(x)).join(" or ")}` };
        }
    }
    return this.count("update", t, g, cur[t.pk]);
  }

  delete(t: TableInfo, cur: Row): Refusal | null {
    const r = this.grant("delete", t);
    if ("no" in r) return r.no;
    const g = r.g;
    if (!g.delete) return { op: "delete", table: t.name, why: "op", text: `${this.route} can't delete ${t.name} rows` };
    return this.mine("delete", t, g, cur) ?? this.count("delete", t, g, cur[t.pk]);
  }

  // `cur`: the row as this run sees it (null: the increment would create it); `stored`: whether
  // it is in the database yet (a row this run inserted isn't).
  increment(t: TableInfo, id: unknown, column: string, by: number, cur: Row | null, stored = cur !== null): Refusal | null {
    const r = this.grant("increment", t);
    if ("no" in r) return r.no;
    const g = r.g;
    const inc = g.increment;
    const no = (why: Refusal["why"], text: string): Refusal => ({ op: "increment", table: t.name, why, text });
    if (!inc) return no("op", `${this.route} can't count in ${t.name}`);
    const cap = inc === "*" ? Infinity : Array.isArray(inc) ? (inc.includes(column) ? Infinity : null) : Object.hasOwn(inc, column) ? inc[column] : null;
    if (cap === null) return no("column", `${this.route} may not count in ${t.name}.${column} (it may count in ${Array.isArray(inc) ? inc.join(", ") : Object.keys(inc).join(", ")})`);
    const mk = `${t.name}\u0000${String(id)}\u0000${column}`;
    const total = (this.moved.get(mk) ?? 0) + by;
    if (Math.abs(total) > cap) return no("amount", `${this.route} may change ${t.name}.${column} by at most ${cap} per request`);
    if (!cur) {
      // Counting in a row that isn't there creates it, with the key and this column: an insert.
      // That row is the player's only when its key is the owner column.
      const ins = g.insert === "*" || (Array.isArray(g.insert) && g.insert.includes(t.pk) && g.insert.includes(column));
      if (!ins) return no("op", `${this.route} can't add ${t.name} rows, and there is no ${t.name} row ${String(id)} to count in`);
      const mine = this.mine("insert", t, g, g.owner === t.pk ? { [t.pk]: id } : null);
      if (mine) return mine;
    } else {
      const mine = this.mine("increment", t, g, cur);
      if (mine) return mine;
    }
    const full = this.count("increment", t, g, id);
    if (full) return full;
    this.moved.set(mk, total);
    this.counted.push({ table: t.name, id, owner: g.owner ?? null, stored });
    return null;
  }
}

// The refusals following the app's instructions can't explain: another player's rows, a table
// or an operation the route doesn't have, a value it may not set, a counter moved too far. A
// column the route doesn't set, one row too many or a write with nobody logged in can as well
// be a model spelling things out or losing count, so those are kept, not held against anyone.
export const OVERREACH: readonly Refusal["why"][] = ["owner", "table", "op", "value", "amount"];

// A run tried writes its route's grant refused: kept on the job (refused; overreach, the ones
// held against the visitor: src/access.ts refused_writes, a flag in src/threat.ts), and in the
// ops log as kinds and tables, never the text (which names the player). `flag: false` keeps
// them without holding them against anyone: a support desk run, whose own triage flags abuse,
// or code a person promoted (no job; `by` says which). Never throws.
export function recordRefusals(
  db: DB,
  job: { id: string | null; route: string },
  refusals: Refusal[],
  o: { flag?: boolean; by?: "agent" | "handler"; handler?: string; shadow?: boolean } = {},
): void {
  try {
    const overreach = o.flag === false ? 0 : refusals.filter((r) => OVERREACH.includes(r.why)).length;
    if (job.id) db.prepare("UPDATE jobs SET refused = COALESCE(refused, 0) + ?, overreach = COALESCE(overreach, 0) + ? WHERE id = ?").run(refusals.length, overreach, job.id);
    event(db, "warn", "grant.refused", {
      job: job.id,
      route: job.route,
      n: refusals.length,
      held: overreach,
      by: o.by ?? "agent",
      ...(o.handler ? { handler: o.handler, ...(o.shadow ? { shadow: true } : {}) } : {}),
      refused: refusals.slice(0, 5).map(({ op, table, why }) => ({ op, table, why })),
    });
  } catch {
    // bookkeeping: the run itself already got its refusals
  }
}

// The guard for one run of `route`, or null when it may write anything. `trapStreet`: the
// platform picked this request for a trap street (src/traps.ts), so the route's trap column is
// open; on any other run it is closed.
export function guardFor(app: AppConfig, route: RouteConfig | null, user: string | null | undefined, o: { trapStreet?: boolean } = {}): WriteGuard | null {
  const w = writesFor(app, route);
  if (w === "*") return null;
  return new WriteGuard(route?.match ?? "this route", w, user ?? null, o.trapStreet ? null : trapColumn(route));
}

// ---------------------------------------------------------------- values

// Values as SQLite stores them (src/store.ts toSql): true is 1, objects are JSON text.
function norm(v: unknown): string | number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "bigint") return Number(v);
  return JSON.stringify(v);
}

function same(a: unknown, b: unknown): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x === null || y === null) return x === y;
  return String(x) === String(y);
}

// A column's declared default as a value: NULL, a number or a quoted string. An expression
// (CURRENT_TIMESTAMP, a function) has no fixed value, so nothing equals it.
const NO_VALUE = Symbol("expression");
function defaultOf(sql: string | null): string | number | null | typeof NO_VALUE {
  if (sql === null) return null;
  const s = sql.trim();
  if (/^null$/i.test(s)) return null;
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^'((?:[^']|'')*)'$/s.exec(s);
  if (m) return m[1].replace(/''/g, "'");
  return NO_VALUE;
}

function isDefault(t: TableInfo, column: string, v: unknown): boolean {
  const c = t.columns.find((x) => x.name === column);
  if (!c) return false;
  const d = defaultOf(c.dflt);
  return d !== NO_VALUE && same(v, d);
}
