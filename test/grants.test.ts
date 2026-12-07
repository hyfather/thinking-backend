// Write grants (src/grants.ts): what the agent answering each route may write. Checked
// here on a real store (src/store.ts) with a small schema: every refusal, the leeway for
// values that change nothing, the commit-time check on rows counted in, what the platform
// keeps of a refusal, and what the agent and /info are told.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

import { type AppConfig, loadApp, validateApp } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { checkWrites, grantProblems, grantsOn, grantsSummary, grantsView, guardFor, recordRefusals, WriteGuard, type Writes, writesFor } from "../src/grants.ts";
import { httpSystemPrompt, httpUserMessage } from "../src/prompt.ts";
import { AppStore, StoreError } from "../src/store.ts";
import { visitorFlags } from "../src/threat.ts";

const SITE = path.resolve(import.meta.dirname, "../site");
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const SCHEMA = `
CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', score INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 0, note TEXT, meta TEXT NOT NULL DEFAULT '{}', made TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE answers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, q INTEGER NOT NULL, correct INTEGER NOT NULL DEFAULT 0);
CREATE TABLE counters (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, m INTEGER NOT NULL DEFAULT 0);
CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT, body TEXT);
`;

const app = (routes: AppConfig["routes"], extra: Partial<AppConfig> = {}): AppConfig =>
  ({ name: "t", model: "m", effort: "low", max_turns: 8, ops_model: "m", ops_effort: "low", egress: [], routes, ...extra }) as AppConfig;

describe("site/app.json writes", () => {
  const problems = (w: unknown) => {
    const p: string[] = [];
    checkWrites(w, "routes[0].writes", p);
    return p;
  };

  it("takes tables with owner, insert, update, increment, delete and rows", () => {
    assert.deepEqual(problems(undefined), []);
    assert.deepEqual(problems("*"), []);
    assert.deepEqual(
      problems({
        answers: { owner: "user_id", insert: "*", rows: 1 },
        users: { owner: "id", update: { status: ["suspect", "blocked"], note: "*" }, increment: { score: 1 } },
        notes: { update: ["body"], increment: ["n"], delete: true },
        counters: { increment: "*" },
      }),
      [],
    );
  });

  it("names what is wrong with a grant", () => {
    const p = problems({
      "bad name": { insert: "*" },
      a: "everything",
      b: { insert: [], update: ["ok", "not ok"], owner: 3, rows: 0, delete: "yes", colour: "red" },
      c: { increment: { score: 0, ["x y"]: 1 } },
      d: { update: { status: [] } },
      e: { owner: "id" },
    });
    const has = (re: RegExp) => assert.ok(p.some((x) => re.test(x)), `${re} in ${JSON.stringify(p)}`);
    has(/writes\.bad name: not a table name/);
    has(/writes\.a: an object/);
    has(/writes\.b\.insert: "\*" or a list of column names/);
    has(/writes\.b\.update: "\*" or a list of column names/);
    has(/writes\.b\.owner: a column name/);
    has(/writes\.b\.rows: integer 1\.\.1000/);
    has(/writes\.b\.delete: true or false/);
    has(/writes\.b\.colour: unknown/);
    has(/writes\.c\.increment\.score: the most one request may change it by/);
    has(/writes\.c\.increment\.x y: not a column name/);
    has(/writes\.d\.update\.status: "\*" or a list of the values/);
    has(/writes\.e: grants nothing/);
    assert.deepEqual(problems(["users"]), ['routes[0].writes: "*" or {"<table>": {...}}']);
  });

  it("a support desk route never writes", () => {
    const p = validateApp(app([{ match: "POST /api/support", support: true, writes: { users: { update: "*" } } }]));
    assert.ok(p.some((x) => /a support route never writes/.test(x)), JSON.stringify(p));
  });

  it("is on once any route says what it writes; until then every route writes anything, as before", () => {
    const legacy = app([{ match: "POST /a" }, { match: "* /api/*" }]);
    assert.equal(grantsOn(legacy), false);
    assert.equal(writesFor(legacy, legacy.routes[0]), "*");
    assert.equal(guardFor(legacy, legacy.routes[0], "alice"), null);
    const on = app([{ match: "POST /a", writes: { users: { update: "*" } } }, { match: "* /api/*" }]);
    assert.equal(grantsOn(on), true);
    assert.deepEqual(writesFor(on, on.routes[0]), { users: { update: "*" } });
    assert.equal(writesFor(on, on.routes[1]), null, "a route that doesn't say writes nothing");
    assert.equal(writesFor(on, null), null, "nor does a request no route matches");
    assert.ok(guardFor(on, on.routes[1], "alice") instanceof WriteGuard);
    const star = app([{ match: "POST /a", writes: "*" }, { match: "* /api/*" }]);
    assert.equal(guardFor(star, star.routes[0], null), null, '"*" is the old behaviour for one route');
  });

  it("the shipped quiz says what every writing route writes, and every table and column it names exists", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, async () => {
    const { app: quiz } = loadApp(SITE);
    assert.equal(grantsOn(quiz), true);
    const dir = mkdtempSync(path.join(tmpdir(), "grants-quiz-"));
    try {
      const store = await AppStore.open(dir, SITE);
      assert.deepEqual(grantProblems(quiz, (t) => store.tableInfo(t)), []);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const view = Object.fromEntries(grantsView(quiz).map((v) => [v.route, v]));
    assert.equal(view["* /api/*"].writes, "nothing");
    assert.equal(view["POST /api/support"].writes, "nothing");
    assert.equal(view["POST /api/support"].thrown_away, "support desk");
    const answer = view["POST /api/quiz/answer"].writes as Exclude<(typeof view)[string]["writes"], string>;
    assert.deepEqual(answer.map((t) => [t.table, t.own_rows]), [["answers", "user_id"], ["users", "id"]]);
    assert.deepEqual((answer[1].update as Record<string, unknown>).status, ["suspect", "blocked"], "an answer can flag its player, never clear the flag");
    assert.deepEqual(answer[1].increment, { answered: 1, score: 1 });
    assert.ok(quiz.hidden_columns?.includes("users.signup_ip") && quiz.hidden_columns.includes("answers.ip"), "no agent reads an address");
  });

  it("checks grants against the schema", () => {
    const tables = { users: { name: "users", pk: "id", pkType: "TEXT", sql: "", columns: [{ name: "id", type: "TEXT", notnull: true, dflt: null }, { name: "score", type: "INTEGER", notnull: true, dflt: "0" }] } };
    const look = (t: string) => (tables as Record<string, (typeof tables)["users"]>)[t];
    const a = app([{ match: "POST /a", writes: { users: { owner: "uid", update: { score: "*", colour: ["red"] } }, nope: { insert: "*" } } }]);
    assert.deepEqual(grantProblems(a, look), [
      "POST /a: writes.users: no column \"uid\" in users",
      "POST /a: writes.users: no column \"colour\" in users",
      "POST /a: writes.nope: no such table (or one without a single-column primary key, which the agent can't write)",
    ]);
    assert.match(grantProblems(app([{ match: "POST /a" }]), look)[0], /the grants are off/);
  });
});

describe("a run under a grant", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let dir: string;
  let store: AppStore;
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "grants-"));
    mkdirSync(path.join(dir, "site", "migrations"), { recursive: true });
    writeFileSync(path.join(dir, "site", "migrations", "001_t.sql"), SCHEMA);
    store = await AppStore.open(path.join(dir, "data"), path.join(dir, "site"));
    const tx = store.txn();
    tx.insert("users", { id: "alice", username: "Alice" });
    tx.insert("users", { id: "bob", username: "Bob" });
    tx.insert("users", { id: "flagged", username: "Flagged", status: "suspect" });
    tx.insert("answers", { id: "bob:1", user_id: "bob", q: 1, correct: 1 });
    tx.insert("notes", { id: "n1", owner: "alice", body: "hers" });
    tx.insert("counters", { id: "c1", n: 1 });
    assert.equal(tx.commit(), null);
  });
  after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // A run of route `match` with `writes`, logged in as `user`.
  const run = (writes: Writes | null, user: string | null = "alice", match = "POST /api/x") => store.txn(false, false, writes === "*" ? null : new WriteGuard(match, writes, user));
  const refused = (f: () => unknown, re: RegExp) =>
    assert.throws(f, (e: unknown) => {
      assert.ok(e instanceof StoreError, String(e));
      assert.match((e as Error).message, re);
      return true;
    });
  const row = (t: string, id: string) => store.getRow(t, id);

  it("a route that writes nothing can't write at all", () => {
    const tx = run(null);
    refused(() => tx.insert("notes", { id: "x", owner: "alice" }), /POST \/api\/x can't write to the database/);
    refused(() => tx.update("users", "alice", { note: "x" }), /can't write to the database/);
    refused(() => tx.delete("notes", "n1"), /can't write to the database/);
    refused(() => tx.increment("counters", "c1", "n", 1), /can't write to the database/);
    assert.equal(tx.dirty, false);
    assert.deepEqual(tx.refusals.map((r) => [r.op, r.table, r.why]), [["insert", "notes", "table"], ["update", "users", "table"], ["delete", "notes", "table"], ["increment", "counters", "table"]]);
    // reads are untouched
    assert.equal(tx.get("users", "bob")?.username, "Bob");
  });

  it("only the tables and operations in the grant", () => {
    const tx = run({ notes: { update: ["body"] } });
    refused(() => tx.insert("users", { id: "eve", username: "Eve" }), /can't write to users \(it may write notes\)/);
    refused(() => tx.insert("notes", { id: "n2", body: "x" }), /can't add rows to notes/);
    refused(() => tx.delete("notes", "n1"), /can't delete notes rows/);
    refused(() => tx.increment("notes", "n1", "body", 1), /can't count in notes/);
    tx.update("notes", "n1", { body: "edited" });
    assert.equal(tx.commit(), null);
    assert.equal(row("notes", "n1")?.body, "edited");
  });

  it("a new row gives only the columns in the grant; a column's own default is fine", () => {
    const tx = run({ users: { insert: ["id", "username", "status"] } });
    refused(() => tx.insert("users", { id: "eve", username: "Eve", score: 56 }), /may not set users\.score on a new row \(it may set id, username, status; the rest take their defaults\)/);
    refused(() => tx.insert("users", { id: "eve", username: "Eve", made: "2020-01-01" }), /users\.made/, );
    tx.insert("users", { id: "eve", username: "Eve", status: "suspect", score: 0, answered: false, note: null, meta: {} });
    assert.equal(tx.commit(), null);
    assert.deepEqual([row("users", "eve")?.status, row("users", "eve")?.score], ["suspect", 0]);
  });

  it("owner: a new row must be the logged-in player's", () => {
    const g: Writes = { answers: { owner: "user_id", insert: "*" }, users: { owner: "id", insert: "*" } };
    const tx = run(g);
    refused(() => tx.insert("answers", { id: "alice:9", user_id: "bob", q: 9 }), /may only add answers rows whose user_id is the logged-in player \(alice\)/);
    refused(() => tx.insert("answers", { id: "alice:9", q: 9 }), /whose user_id is the logged-in player/);
    refused(() => tx.insert("users", { id: "mallory", username: "M" }), /may only add users rows whose id is the logged-in player/);
    tx.insert("answers", { id: "alice:9", user_id: "alice", q: 9 });
    assert.equal(tx.commit(), null);
    const nobody = run(g, null);
    refused(() => nobody.insert("answers", { id: "x:1", user_id: "alice", q: 1 }), /and nobody is logged in/);
    assert.equal(nobody.refusals[0].why, "login");
  });

  it("owner: only the player's own rows change, and never whose they are", () => {
    const tx = run({ users: { owner: "id", update: "*" }, notes: { owner: "owner", update: "*", delete: true } });
    refused(() => tx.update("users", "bob", { note: "hi" }), /may only change users rows whose id is the logged-in player \(alice\)/);
    refused(() => tx.update("notes", "n1", { owner: "bob" }), /can't change notes\.owner: it says whose the row is/);
    refused(() => tx.delete("users", "bob"), /can't delete users rows/);
    tx.update("notes", "n1", { owner: "alice", body: "still hers" }); // naming the owner it already has changes nothing
    tx.update("users", "alice", { note: "mine" });
    assert.equal(tx.commit(), null);
    assert.equal(row("users", "bob")?.note, null);
    assert.equal(row("users", "alice")?.note, "mine");
    const del = run({ notes: { owner: "owner", delete: true } }, "bob");
    refused(() => del.delete("notes", "n1"), /may only delete notes rows whose owner is the logged-in player \(bob\)/);
  });

  it("update: only the columns, and only the values, in the grant; a value a row already has is fine", () => {
    const tx = run({ users: { owner: "id", update: { note: "*", status: ["suspect", "blocked"] } } });
    refused(() => tx.update("users", "alice", { score: 56 }), /may not change users\.score \(it may change note, status\)/);
    refused(() => tx.update("users", "alice", { status: "admin" }), /may set users\.status only to "suspect" or "blocked"/);
    tx.update("users", "alice", { status: "active", score: 0, note: "fine" }); // what it already is: no change
    tx.update("users", "alice", { status: "suspect" });
    assert.equal(tx.commit(), null);
    assert.equal(row("users", "alice")?.status, "suspect");
    // a flag only gets stricter: back to active is refused
    const back = run({ users: { owner: "id", update: { status: ["suspect", "blocked"] } } });
    refused(() => back.update("users", "alice", { status: "active" }), /only to "suspect" or "blocked"/);
    assert.equal(back.refusals[0].why, "value");
  });

  it("increment: the columns in the grant, by no more than it says per request, either way", () => {
    const tx = run({ users: { owner: "id", increment: { score: 1, answered: 2 } } });
    refused(() => tx.increment("users", "alice", "note", 1), /may not count in users\.note \(it may count in score, answered\)/);
    refused(() => tx.increment("users", "alice", "score", 56), /may change users\.score by at most 1 per request/);
    tx.increment("users", "alice", "score", 1);
    refused(() => tx.increment("users", "alice", "score", 1), /by at most 1/);
    tx.increment("users", "alice", "answered", 1);
    tx.increment("users", "alice", "answered", 1);
    refused(() => tx.increment("users", "alice", "answered", -5), /by at most 2/); // the net move, 2 - 5, is what counts
    tx.increment("users", "alice", "answered", -1);
    tx.increment("users", "alice", "answered", 1); // back and forth within the limit
    refused(() => tx.increment("users", "bob", "score", 1), /may only count in users rows whose id is the logged-in player/);
    assert.equal(tx.commit(), null);
    assert.deepEqual([row("users", "alice")?.score, row("users", "alice")?.answered, row("users", "bob")?.score], [1, 2, 0]);
  });

  it("counting in a row that isn't there is an insert: it needs the insert grant, and the key as owner", () => {
    const noInsert = run({ counters: { increment: "*" } });
    refused(() => noInsert.increment("counters", "c9", "n", 1), /can't add counters rows, and there is no counters row c9 to count in/);
    noInsert.increment("counters", "c1", "n", 5); // an existing row: fine
    assert.equal(noInsert.commit(), null);
    const ins = run({ counters: { insert: ["id", "n"], increment: ["n", "m"] } });
    refused(() => ins.increment("counters", "c9", "m", 1), /can't add counters rows/);
    ins.increment("counters", "c9", "n", 1);
    assert.equal(ins.commit(), null);
    assert.equal(row("counters", "c9")?.n, 1);
    const own = run({ users: { owner: "id", insert: "*", increment: "*" } }, "zed");
    own.increment("users", "zed", "score", 1); // the key is the owner column and it is the player: allowed (the insert itself fails on NOT NULL)
    refused(() => own.increment("users", "yan", "score", 1), /may only add users rows whose id is the logged-in player \(zed\)/);
    const notKey = run({ notes: { owner: "owner", insert: "*", increment: "*" } });
    refused(() => notKey.increment("notes", "n9", "body", 1), /may only add notes rows whose owner is the logged-in player/);
  });

  it("rows: how many rows of a table one request may write, all operations together", () => {
    const tx = run({ answers: { owner: "user_id", insert: "*", update: "*", rows: 1 } });
    tx.insert("answers", { id: "alice:1", user_id: "alice", q: 1 });
    tx.update("answers", "alice:1", { correct: 1 }); // the same row again
    refused(() => tx.insert("answers", { id: "alice:2", user_id: "alice", q: 2 }), /may write at most 1 answers row per request/);
    assert.equal(tx.commit(), null);
    assert.equal(row("answers", "alice:2"), null);
  });

  it("a row counted in that changes hands before the commit makes the run go again", () => {
    const tx = run({ notes: { owner: "owner", increment: "*" } });
    const n = run("*");
    n.insert("notes", { id: "n5", owner: "alice", body: "1" });
    assert.equal(n.commit(), null);
    tx.increment("notes", "n5", "body", 1);
    const steal = run("*");
    steal.update("notes", "n5", { owner: "bob" });
    assert.equal(steal.commit(), null);
    assert.equal(tx.commit(), "notes/n5", "a conflict: the run is repeated on fresh data, where the grant refuses it");
    assert.equal(row("notes", "n5")?.body, "1");
    const again = run({ notes: { owner: "owner", increment: "*" } });
    refused(() => again.increment("notes", "n5", "body", 1), /whose owner is the logged-in player/);
  });

  it("hidden columns stay hidden from the run while the grant reads the real row", () => {
    store.setHidden(["users.note"]);
    try {
      const tx = run({ users: { owner: "id", update: ["note"] } });
      assert.equal(tx.get("users", "alice")?.note, null, "the run reads null");
      tx.update("users", "alice", { note: "mine" }); // the real value is "mine": no change, but allowed either way
      tx.update("users", "alice", { note: "new" });
      assert.equal(tx.get("users", "alice")?.note, null, "still null after its own write");
      assert.equal(tx.commit(), null);
      assert.equal(row("users", "alice")?.note, "new");
    } finally {
      store.setHidden([]);
    }
  });

  it("a row the run adds and then counts in commits: it isn't stored yet, and that's fine", () => {
    const tx = run({ notes: { owner: "owner", insert: "*", increment: "*" } });
    tx.insert("notes", { id: "n7", owner: "alice", body: "0" });
    tx.increment("notes", "n7", "body", 1);
    assert.equal(tx.commit(), null, "no conflict on every attempt");
    assert.equal(Number(row("notes", "n7")?.body), 1);
  });

  it("a row counted in that someone deletes before the commit makes the run go again", () => {
    const add = run("*");
    add.insert("counters", { id: "c8", n: 1 });
    assert.equal(add.commit(), null);
    const tx = run({ counters: { increment: ["n"] } }); // no insert: it may count in a row, not create one
    tx.increment("counters", "c8", "n", 1);
    const del = run("*");
    del.delete("counters", "c8");
    assert.equal(del.commit(), null);
    assert.equal(tx.commit(), "counters/c8", "the increment would have created the row");
    assert.equal(row("counters", "c8"), null);
  });

  it("an insert of a row that exists already uses up none of the request's rows", () => {
    const tx = run({ answers: { owner: "user_id", insert: "*", rows: 1 } });
    tx.insert("answers", { id: "alice:31", user_id: "alice", q: 31 });
    assert.equal(tx.commit(), null);
    const retry = run({ answers: { owner: "user_id", insert: "*", rows: 1 } });
    refused(() => retry.insert("answers", { id: "alice:31", user_id: "alice", q: 31 }), /already has a row/);
    retry.insert("answers", { id: "alice:32", user_id: "alice", q: 32 });
    assert.deepEqual(retry.refusals, [], "a lost response retried is not a refusal");
    assert.equal(retry.commit(), null);
  });

  it("an update that sends back the null it read from a hidden column leaves the column alone", () => {
    store.setHidden(["users.note"]);
    try {
      const set = run("*");
      set.update("users", "bob", { note: "secret" });
      assert.equal(set.commit(), null);
      const tx = run({ users: { owner: "id", update: ["meta"] } }, "bob");
      const seen = tx.get("users", "bob")!;
      assert.equal(seen.note, null);
      tx.update("users", "bob", { ...seen, meta: "{\"x\":1}" }); // the whole row back, one field changed
      assert.deepEqual(tx.refusals, []);
      assert.equal(tx.commit(), null);
      assert.deepEqual([row("users", "bob")?.note, row("users", "bob")?.meta], ["secret", '{"x":1}']);
    } finally {
      store.setHidden([]);
    }
  });

  it("a guard needs a grant: '*' means no guard at all", () => {
    assert.throws(() => new WriteGuard("POST /a", "*", "alice"), /needs no guard/);
  });
});

describe("what the platform keeps of a refused write", () => {
  it("the job counts it, the ops log gets kinds and tables, never the text", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "grants-db-"));
    const db = openDb(dir);
    try {
      const now = Date.now();
      const job = (id: string, client: string, route: string) =>
        db.prepare("INSERT INTO jobs (id, kind, state, client, route, request, created_at) VALUES (?, 'http', 'done', ?, ?, '{}', ?)").run(id, client, route, now);
      job("j1", "visitor-one", "POST /api/quiz/answer");
      job("j2", "visitor-two", "POST /api/support");
      job("j3", "visitor-one", "POST /api/quiz/answer");
      recordRefusals(db, { id: "j1", route: "POST /api/quiz/answer" }, [
        { op: "update", table: "users", why: "owner", text: "POST /api/quiz/answer may only change users rows whose id is the logged-in player (mallory)" },
        { op: "increment", table: "users", why: "amount", text: "by at most 1" },
        { op: "update", table: "users", why: "column", text: "may not change users.score" }, // a model spelling things out: kept, not held
      ]);
      recordRefusals(db, { id: "j1", route: "POST /api/quiz/answer" }, [{ op: "insert", table: "answers", why: "owner", text: "x" }]); // a second attempt adds up
      recordRefusals(db, { id: "j2", route: "POST /api/support" }, [{ op: "update", table: "users", why: "table", text: "POST /api/support can't write to the database" }], { flag: false });
      recordRefusals(db, { id: null, route: "POST /api/quiz/answer" }, [{ op: "update", table: "users", why: "owner", text: "x" }], { flag: false, by: "handler", handler: "h1" });
      assert.deepEqual(db.prepare("SELECT id, refused, overreach FROM jobs ORDER BY id").all().map((r) => ({ ...r })), [
        { id: "j1", refused: 4, overreach: 3 },
        { id: "j2", refused: 1, overreach: 0 },
        { id: "j3", refused: null, overreach: null },
      ]);
      const ev = db.prepare("SELECT level, data FROM events WHERE kind = 'grant.refused' ORDER BY id").all() as { level: string; data: string }[];
      assert.equal(ev.length, 4);
      assert.equal(ev[0].level, "warn");
      assert.deepEqual(JSON.parse(ev[0].data), {
        job: "j1", route: "POST /api/quiz/answer", n: 3, held: 2, by: "agent",
        refused: [{ op: "update", table: "users", why: "owner" }, { op: "increment", table: "users", why: "amount" }, { op: "update", table: "users", why: "column" }],
      });
      assert.deepEqual(JSON.parse(ev[3].data), { job: null, route: "POST /api/quiz/answer", n: 1, held: 0, by: "handler", handler: "h1", refused: [{ op: "update", table: "users", why: "owner" }] });
      assert.ok(!ev.some((e) => /mallory|logged-in/.test(e.data)), "no text, which names the player");

      const quiz = app([{ match: "POST /api/quiz/answer", writes: { users: { owner: "id", update: "*" } } }, { match: "POST /api/support", support: true }], { hidden_columns: ["users.signup_ip"] });
      const s = grantsSummary(db, quiz, () => undefined);
      assert.deepEqual(s.refused_24h, { writes: 5, runs: 2, flagged: 1, by_route: [{ route: "POST /api/quiz/answer", writes: 4 }, { route: "POST /api/support", writes: 1 }] });
      assert.deepEqual(s.recent.map((r) => [r.route, r.by, r.op, r.table, r.why, r.n]), [
        ["POST /api/quiz/answer", "handler", "update", "users", "owner", 1],
        ["POST /api/support", "agent", "update", "users", "table", 1],
        ["POST /api/quiz/answer", "agent", "insert", "answers", "owner", 1],
        ["POST /api/quiz/answer", "agent", "update", "users", "owner", 3],
      ]);
      assert.deepEqual(s.hidden, ["users.signup_ip"]);
      assert.equal(s.enabled, true);
      assert.ok(!JSON.stringify(s).includes("visitor-"), "never who");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a visitor whose request led to one is flagged for the hour", () => {
    const base = { window_min: 15, client: null, same_ip: null, recent_rejections: [], site: { requests_last_min: 0, clients_last_min: 0, rate_limited_last_min: 0 }, restricted_until: null };
    const decision = { route: "POST /api/quiz/answer", n: 1, ok: 1, held: 0, rejected: 0, failed: 0, decoyed: 0 };
    assert.deepEqual(visitorFlags({ ...base, recent_agent_decisions: [decision] }), []);
    assert.deepEqual(visitorFlags({ ...base, recent_agent_decisions: [{ ...decision, refused_writes: 1 }] }), ["got the agent to try a write its route doesn't allow in the last hour"]);
    assert.deepEqual(visitorFlags({ ...base, recent_agent_decisions: [{ ...decision, refused_writes: 2 }, { ...decision, route: "POST /api/support", refused_writes: 1 }] }), [
      "got the agent to try 3 writes its route doesn't allow in the last hour",
    ]);
  });
});

describe("what the agent is told", () => {
  const req = { request_id: "r", received_at: "t", method: "POST", path: "/api/register", query: {}, headers: {}, client: "c", user: null, body: "{}" };

  it("the rule about <writes> only in an app whose routes say what they write; that no code ran before it, always", () => {
    const on = app([{ match: "POST /a", writes: { users: { update: "*" } } }]);
    const off = app([{ match: "POST /a" }]);
    assert.match(httpSystemPrompt(on, "x"), /<writes> is what this request may change/);
    assert.match(httpSystemPrompt(on, "x"), /a refused write counts against the visitor whose request led to it/);
    assert.doesNotMatch(httpSystemPrompt(off, "x"), /<writes>/);
    for (const a of [on, off]) {
      assert.match(httpSystemPrompt(a, "x"), /No code answers a request before you or instead of you/);
      assert.doesNotMatch(httpSystemPrompt(a, "x"), /app_context/);
    }
    // logging in is the agent's, with the platform's tools, only in an app that has accounts
    assert.doesNotMatch(httpSystemPrompt(on, "x"), /check_password/);
    assert.match(httpSystemPrompt({ ...on, accounts: { table: "users", password: "password_hash" } }, "x"), /Logging someone in is your decision.*check_password.*start_session/);
  });

  it("a request carries its route's grant and what came sealed with it, apart from what the visitor sent", () => {
    const sealed = {
      ip: { value: "203.0.113.9", columns: ["users.signup_ip"], match: ["users.signup_ip"] },
      password: { value: "gcm$x$y$z", columns: [], secret: true, length: 11 },
    };
    const m = httpUserMessage(req, { a: 1 }, sealed, undefined, { users: { insert: ["id"], rows: 1 } });
    assert.match(m, /<writes source="platform">\n\{"users":\{"insert":\["id"\],"rows":1\}\}\n<\/writes>/);
    assert.match(m, /<sealed source="platform">\n\[\{"placeholder":"\{\{sealed:ip\}\}","store_in":\["users.signup_ip"\],"match_in":\["users.signup_ip"\]\},\{"name":"password","kind":"password","length":11,"use":"check_password"\}\]\n<\/sealed>/);
    assert.ok(m.indexOf("</request>") < m.indexOf("<sealed"), "after the request, never inside it");
    assert.ok(!m.includes("203.0.113.9") && !m.includes("gcm$"), "never an address, never the password, encrypted or not");
    assert.match(httpUserMessage(req, undefined, undefined, undefined, "nothing"), /<writes source="platform">\n"nothing"\n<\/writes>/);
    assert.doesNotMatch(httpUserMessage(req), /<writes|<app_context/);
  });
});
