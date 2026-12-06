// Trap streets (src/traps.ts): the route option, the marks (account and browser, extended, lifted),
// which items the platform picks, the gate on a made-up answer (only where it picked one), the
// fingerprints and the copy check (word for word, whatever the formatting; how many and when,
// never which), the trap column closed outside a trap street, what <access_context>, the visitor
// flags, /info and the prompts say.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { AccessTracker } from "../src/access.ts";
import { type AppConfig, loadApp, validateApp } from "../src/config.ts";
import { type DB, knobDefaults, openDb } from "../src/db.ts";
import { guardFor, WriteGuard } from "../src/grants.ts";
import { httpSystemPrompt, responseSchema } from "../src/prompt.ts";
import { AppStore, StoreError } from "../src/store.ts";
import { visitorFlags } from "../src/threat.ts";
import { runTool, toolsFor } from "../src/tools.ts";
import {
  CHECKS_PER_HOUR,
  CheckLimiter,
  checkCopy,
  copierOf,
  copierSignals,
  declaredTraps,
  finishTrap,
  itemOf,
  liftCopier,
  MARK_ACCOUNT_DAYS,
  MARK_VISITOR_HOURS,
  markCopier,
  noteCheck,
  normText,
  pickTrap,
  publicCheck,
  recordTraps,
  TRAP_TTL_DAYS,
  type TrapRun,
  trapProblems,
  trapStreetFor,
  trapSummary,
  trapsOn,
} from "../src/traps.ts";
import type { HttpResponse, JobRow } from "../src/types.ts";
import { pathToFileURL } from "node:url";
import { Trace } from "../src/trace.ts";

const dirs: string[] = [];
const freshDb = (): DB => {
  const d = mkdtempSync(path.join(tmpdir(), "traps-test-"));
  dirs.push(d);
  return openDb(d);
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const SITE = path.resolve(import.meta.dirname, "../site");
const quiz = loadApp(SITE).app;
const ANSWER = "POST /api/quiz/answer";
const answerRoute = quiz.routes.find((r) => r.match === ANSWER)!;
const C = (c: string) => c.padEnd(32, "0"); // a client id
const HOUR = 3_600_000;
const DAY = 86_400_000;
const app = (routes: AppConfig["routes"], extra: Partial<AppConfig> = {}): AppConfig =>
  ({ name: "t", model: "m", effort: "low", max_turns: 8, ops_model: "m", ops_effort: "low", egress: [], routes, ...extra }) as AppConfig;
const json = (status: number, b: unknown): HttpResponse => ({ status, content_type: "application/json", body: JSON.stringify(b), cache: "private", cache_ttl_s: 30 });
const run = (o: Partial<TrapRun> = {}): TrapRun => ({ copying: true, trap_street: true, item: "12", ...o });
const MADE_UP = "Status it was: Dorsey's first prototype carried that name until a 2006 rename at the Odeo offices.";

describe("site/app.json traps", () => {
  const problems = (traps: unknown, extra: Partial<AppConfig> = {}, route: Record<string, unknown> = {}) =>
    validateApp(app([{ match: "POST /api/a", writes: { answers: { insert: "*" } }, traps, ...route } as never], { hidden_columns: ["answers.trap"], ...extra }));

  it("takes the item, how many, and the column", () => {
    assert.deepEqual(problems({ item: "body.question", one_in: 3, column: "answers.trap" }), []);
    assert.deepEqual(problems({ item: "query.id" }), []);
    assert.deepEqual(validateApp(quiz), []);
    assert.deepEqual(answerRoute.traps, { item: "body.question", one_in: 3, column: "answers.trap" });
    assert.equal(trapsOn(quiz), true);
    assert.equal(trapsOn(app([{ match: "GET /x" }])), false);
  });

  it("names what is wrong with them", () => {
    assert.match(problems("yes").join(), /routes\[0\]\.traps: \{"item"/);
    assert.match(problems({ item: "header.x" }).join(), /traps\.item: where the request names/);
    assert.match(problems({ item: "body.q", one_in: 1 }).join(), /one_in: integer 2\.\.10/);
    assert.match(problems({ item: "body.q", one_in: 11 }).join(), /one_in: integer 2\.\.10/);
    assert.match(problems({ item: "body.q", colour: "red" }).join(), /traps\.colour: unknown/);
    assert.match(problems({ item: "body.q", column: "trap" }).join(), /traps\.column: "table\.column"/);
    // which answers were made up is what a copier wants: the column must be hidden from every agent
    assert.match(problems({ item: "body.q", column: "answers.trap" }, { hidden_columns: [] }).join(), /must also be in hidden_columns/);
    // and kept to trap streets by the route's grant
    assert.match(problems({ item: "body.q", column: "answers.trap" }, {}, { writes: undefined }).join(), /the route's "writes" must grant answers/);
    assert.match(problems({ item: "body.q", column: "answers.trap" }, {}, { writes: { users: { insert: "*" } } }).join(), /must grant answers/);
    assert.match(problems({ item: "body.q" }, {}, { support: true, match: "POST /api/support" }).join(), /a support route can't have trap streets/);
    assert.match(problems({ item: "body.q" }, {}, { decoys: true }).join(), /can't also have trap streets/);
  });

  it("checks the column against the schema", () => {
    const table = (cols: string[]) => (n: string) => (n === "answers" ? { columns: cols.map((name) => ({ name })) } : undefined);
    assert.deepEqual(trapProblems(quiz, table(["id", "trap"])), []);
    assert.deepEqual(trapProblems(quiz, table(["id"])), [`${ANSWER}: traps.column: no column trap in answers`]);
  });
});

describe("which items get a trap street", () => {
  it("reads the item from the body or the query", () => {
    assert.equal(itemOf(answerRoute, { body: JSON.stringify({ question: 12, choice: 0 }), query: {} }), "12");
    assert.equal(itemOf(answerRoute, { body: "not json", query: {} }), "");
    assert.equal(itemOf(answerRoute, { body: "[1]", query: {} }), "");
    assert.equal(itemOf(answerRoute, { body: JSON.stringify({ question: { x: 1 } }), query: {} }), "");
    assert.equal(itemOf({ match: "GET /a", traps: { item: "query.id" } }, { body: null, query: { id: "abc" } }), "abc");
    assert.equal(itemOf({ match: "GET /a" }, { body: "{}", query: {} }), "");
  });

  it("about one in `one_in`, the same ones every time for a copier, different ones for the next", () => {
    const items = Array.from({ length: 3000 }, (_, i) => String(i + 1));
    const a = items.filter((i) => pickTrap("secret", "u:alice", i, 3));
    assert.ok(a.length > 850 && a.length < 1150, String(a.length));
    assert.deepEqual(items.filter((i) => pickTrap("secret", "u:alice", i, 3)), a); // deterministic
    const b = items.filter((i) => pickTrap("secret", "u:bob", i, 3));
    assert.notDeepEqual(b, a);
    assert.notDeepEqual(items.filter((i) => pickTrap("other secret", "u:alice", i, 3)), a); // and secret
    assert.ok(items.filter((i) => pickTrap("secret", "u:alice", i, 10)).length < 400);
    assert.equal(pickTrap("secret", "u:alice", "", 2), false); // nothing named, nothing picked
  });

  it("is added to <access_context> only on a trap route, for a marked visitor", () => {
    const req = { body: JSON.stringify({ question: 7 }), query: {}, client: C("c1"), user: { id: "alice", username: "alice" } };
    const signals = { since_min_ago: 3, by: "account" as const };
    assert.equal(trapStreetFor("s", answerRoute, req, undefined), undefined);
    assert.deepEqual(trapStreetFor("s", { match: "POST /api/register" }, req, signals), signals);
    const got = trapStreetFor("s", answerRoute, req, signals)!;
    assert.equal(got.trap_street, pickTrap("s", "u:alice", "7", 3));
    // a visitor with no account is picked by their browser
    assert.equal(trapStreetFor("s", answerRoute, { ...req, user: null }, signals)!.trap_street, pickTrap("s", `c:${C("c1")}`, "7", 3));
  });
});

describe("marks", () => {
  it("covers the account for days and the browser for hours, extended, never shortened", () => {
    const db = freshDb();
    const t0 = 1_800_000_000_000;
    const m = { client: C("c1"), user_id: "alice", addr: "a1", job_id: "j1", route: ANSWER, why: "  four answers   in a second\nfrom curl " };
    assert.deepEqual(markCopier(db, m, t0), { account: true, visitor: true });
    const rows = db.prepare("SELECT who, user_id, client, why, since, until FROM copiers ORDER BY who").all() as Record<string, unknown>[];
    assert.deepEqual(rows.map((r) => [r.who, r.user_id, r.until]), [[`c:${C("c1")}`, "alice", t0 + MARK_VISITOR_HOURS * HOUR], ["u:alice", "alice", t0 + MARK_ACCOUNT_DAYS * DAY]]);
    assert.equal(rows[0].why, "four answers in a second from curl");
    // the account, from any browser; the browser, under any account (a copier signing up again)
    assert.equal(copierOf(db, C("c2"), "alice", t0 + HOUR)?.by, "account");
    assert.equal(copierOf(db, C("c1"), "bob", t0 + HOUR)?.by, "visitor");
    assert.equal(copierOf(db, C("c1"), null, t0 + HOUR)?.by, "visitor");
    assert.equal(copierOf(db, C("c2"), "bob", t0 + HOUR), null);
    assert.equal(copierOf(db, C("c1"), "bob", t0 + 2 * DAY), null); // the browser's ran out
    assert.equal(copierOf(db, null, null, t0), null);
    // marked again: extended, and `since` kept while it is live
    markCopier(db, { ...m, job_id: "j2" }, t0 + DAY);
    const u = db.prepare("SELECT since, until, job_id FROM copiers WHERE who = 'u:alice'").get() as Record<string, number | string>;
    assert.deepEqual([u.since, u.until, u.job_id], [t0, t0 + DAY + MARK_ACCOUNT_DAYS * DAY, "j2"]);
    // a visitor not logged in: the browser only
    assert.deepEqual(markCopier(db, { ...m, client: C("c9"), user_id: null }, t0), { account: false, visitor: true });
  });

  it("the owner lifts one by account, by browser, or all, and a lifted mark can be made again", () => {
    const db = freshDb();
    const t0 = Date.now();
    markCopier(db, { client: C("c1"), user_id: "alice", addr: "a", job_id: "j1", route: ANSWER, why: "fast and API-only" }, t0);
    markCopier(db, { client: C("c2"), user_id: "bob", addr: "a", job_id: "j2", route: ANSWER, why: "fast and API-only" }, t0);
    // by account: their browser's mark goes too (it was made while they were logged in)
    assert.equal(liftCopier(db, "Alice", "operator", t0 + 1), 2);
    assert.equal(copierOf(db, C("c1"), "alice", t0 + 2), null);
    assert.equal(liftCopier(db, "alice", "operator", t0 + 3), 0); // nothing live left
    // by browser: at least 8 characters of its id
    assert.equal(liftCopier(db, C("c2").slice(0, 7), "operator", t0 + 3), 0);
    assert.equal(liftCopier(db, C("c2").slice(0, 8), "operator", t0 + 3), 1);
    assert.equal(copierOf(db, C("c2"), "bob", t0 + 4)?.by, "account");
    assert.equal(liftCopier(db, "all", "operator", t0 + 5), 1);
    assert.equal(copierOf(db, C("c2"), "bob", t0 + 6), null);
    markCopier(db, { client: C("c1"), user_id: "alice", addr: "a", job_id: "j3", route: ANSWER, why: "back at it again" }, t0 + 7);
    const c = copierOf(db, C("c1"), "alice", t0 + 8)!;
    assert.deepEqual([c.since, c.job_id], [t0 + 7, "j3"]);
  });

  it("<access_context> says so, and the visitor is flagged", () => {
    const db = freshDb();
    const tracker = new AccessTracker("salt");
    const ip = "203.0.113.7";
    const ua = "python-requests/2.32";
    const client = tracker.clientId(ip, ua);
    tracker.record(ip, ua, "POST", "/api/quiz/answer", 200, false, false);
    assert.equal(tracker.context(db, client, null, { user: "alice" }).copying, undefined);
    markCopier(db, { client, user_id: "alice", addr: "a", job_id: "j1", route: ANSWER, why: "fast and API-only" }, Date.now() - 5 * 60_000);
    const ctx = tracker.context(db, client, null, { user: "alice" });
    assert.deepEqual(ctx.copying, { since_min_ago: 5, by: "account" });
    assert.match(visitorFlags(ctx).join(), /copying the app's content, not using it \(their account is marked\)/);
    assert.deepEqual(copierSignals(db, client, null)?.by, "visitor");
    assert.equal(copierSignals(new DatabaseSync(":memory:") as unknown as DB, client, null), undefined); // no table yet: nobody
  });
});

describe("page views", () => {
  it("say how long ago this browser loaded a page, kept while it stays active", () => {
    const db = freshDb();
    const t = new AccessTracker("salt");
    const ip = "198.51.100.3";
    const ua = "Mozilla/5.0 test";
    const client = t.clientId(ip, ua);
    t.record(ip, ua, "GET", "/api/quiz", 200, false, false);
    assert.equal(t.context(db, client, null).client?.last_page_view_min_ago, undefined); // an API client, so far
    t.pageView(ip, ua, Date.now() - 20 * 60_000); // twenty minutes ago, and active since
    assert.equal(t.context(db, client, null).client?.last_page_view_min_ago, 20);
    t.sweep();
    assert.equal(t.context(db, client, null).client?.last_page_view_min_ago, 20);
    // a page view alone keeps a browser on record for the window
    const other = t.clientId("198.51.100.4", ua);
    t.pageView("198.51.100.4", ua);
    t.sweep();
    assert.equal(t.context(db, other, null).client?.last_page_view_min_ago, 0);
    t.pageView("", ua); // no address, nothing
  });
});

describe("a made-up answer", () => {
  const body = { question: 12, choice: 0, correct: false, answer: 1, answer_text: "Status", explanation: MADE_UP, source: "https://example.com" };
  const r = json(200, body);

  it("is nothing to do when the agent says nothing was made up", () => {
    assert.deepEqual(finishTrap({ ...r }, r, run()), { declared: false });
    assert.deepEqual(finishTrap({ ...r, trap: [] }, r, run()), { declared: false });
    assert.deepEqual(finishTrap({ ...r, trap: null }, r, undefined), { declared: false });
    assert.deepEqual(declaredTraps({ trap: ["  a  ", "", 3, "b"] }), ["a", "b"]);
    assert.deepEqual(declaredTraps({ trap: "one" }), ["one"]);
  });

  it("is served only on an item the platform picked for a marked copier, on a route with trap streets", () => {
    const refusedFor = (o: unknown, tr: TrapRun | undefined) => {
      const t = finishTrap(o, r, tr);
      assert.ok(t.declared && !t.served);
      assert.equal(t.response.status, 502);
      assert.equal(t.response.cache, "none");
      return t.why;
    };
    assert.match(refusedFor({ trap: [MADE_UP] }, undefined), /this route has no trap streets/);
    assert.match(refusedFor({ trap: [MADE_UP] }, run({ copying: false, trap_street: false })), /a visitor nobody marked/);
    assert.match(refusedFor({ trap: [MADE_UP] }, run({ trap_street: false })), /didn't pick this item/);
    assert.match(refusedFor({ trap: "something" }, run({ copying: false, trap_street: false })), /nobody marked/); // any shape counts
    assert.match(refusedFor({ trap: ["a b c d e", "f g h i j", "k l m n o", "p q r s t"] }, run()), /4 made-up passages, more than 3/);
    // on a picked item, one it can't read is still served, with nothing kept to find it by
    const unreadable = finishTrap({ trap: [1, 2] }, r, run());
    assert.ok(unreadable.declared && unreadable.served && unreadable.passages.length === 0);
    const four = finishTrap({ trap: [MADE_UP] }, json(409, { error: "Answer question 3 next." }), run());
    assert.ok(four.declared && !four.served && /not with 409/.test(four.why));
  });

  it("keeps the passages that really are in the body, of at least five words, and is never cached", () => {
    const t = finishTrap({ trap: [MADE_UP, "Not in the body at all, not one bit of it.", "Too short here"] }, r, run());
    assert.ok(t.declared && t.served);
    assert.deepEqual(t.passages, [MADE_UP]);
    assert.equal(t.unmatched, 2);
    assert.equal(t.response.cache, "none");
    assert.equal(t.response.cache_ttl_s, 0);
    assert.equal(t.response.body, r.body);
    // found in the body as the client gets it, JSON escapes and all
    const quoted = json(200, { explanation: 'He said "twttr" at 3:30 — then left the building.' });
    const q = finishTrap({ trap: ['He said "twttr" at 3:30 — then left the building.'] }, quoted, run());
    assert.ok(q.declared && q.served && q.passages.length === 1);
  });
});

describe("fingerprints and the copy check", () => {
  const plant = (db: DB, who: { client: string; user: string | null }, passages: string[], at: number, item = "1") =>
    recordTraps(db, { job_id: `j-${at}`, route: ANSWER, client: who.client, addr: "a", user_id: who.user, item, passages }, at);

  it("normalizes case, punctuation, quotes, spacing and JSON escapes", () => {
    assert.equal(normText("  “Status”, it WAS —\n2006!  "), "status it was 2006");
    assert.equal(normText('Dorsey\\u2019s \\"first\\" prototype\\nhere'), "dorsey s first prototype here");
    assert.equal(normText("Ａｂｃ"), "abc"); // full-width folded
  });

  it("finds a trap street word for word in any text, and says whose copy it is", () => {
    const db = freshDb();
    const t0 = Date.now() - HOUR;
    markCopier(db, { client: C("c1"), user_id: "alice", addr: "a", job_id: "jm", route: ANSWER, why: "copying the quiz" }, t0 - 60_000);
    plant(db, { client: C("c1"), user: "alice" }, [MADE_UP], t0, "1");
    plant(db, { client: C("c1"), user: "alice" }, ["U2 it was: the deal was signed at a 2013 dinner in Dublin with Bono."], t0 + 60_000, "2");
    plant(db, { client: C("c1"), user: "alice" }, ["Coinbase it was not: Binance bought the slot in 2021 for nine million."], t0 + 120_000, "3");
    plant(db, { client: C("c2"), user: "bob" }, ["Odeo it was, according to a keynote slide that was cut in 2007."], t0, "1");
    // a JSON copy, pretty-printed, with escapes
    const copy = JSON.stringify([{ question: 1, answer: "Status", explanation: MADE_UP.replace("'", "’") }, { question: 2, answer: "U2", explanation: "U2 it was: the deal was signed at a 2013 dinner in Dublin with Bono." }], null, 2);
    const r = checkCopy(db, copy);
    assert.equal(r.found, 2);
    assert.equal(r.copies.length, 1);
    assert.deepEqual([r.copies[0].traps, r.copies[0].planted, r.copies[0].from, r.copies[0].to, r.copies[0].marked_at], [2, 3, t0, t0 + 60_000, t0 - 60_000]);
    assert.deepEqual(r.detail.map((d) => [d.copier, d.user_id, d.items.sort()]), [["u:alice", "alice", ["1", "2"]]]);
    // the same in prose, an HTML table, a CSV: formatting doesn't matter
    assert.equal(checkCopy(db, `<td>Status</td><td>STATUS IT WAS — Dorsey's first prototype carried that name until a 2006 rename at the Odeo offices</td>`).found, 1);
    // two copiers' trap streets in one text: two copies
    const both = checkCopy(db, `${MADE_UP}\n"Odeo it was, according to a keynote slide that was cut in 2007."`);
    assert.deepEqual([both.found, both.copies.length], [2, 2]);
    // part of a passage isn't the passage, and the truth is not a trap street
    assert.equal(checkCopy(db, "Status it was: Dorsey's first prototype carried that name").found, 0);
    assert.equal(checkCopy(db, "The original branding dropped the vowels. The album was Songs of Innocence.").found, 0);
  });

  it("says how many and when, to the minute, never which or whose, and keeps a record", () => {
    const db = freshDb();
    const at = Date.UTC(2026, 11, 6, 14, 2, 37);
    plant(db, { client: C("c1"), user: "alice" }, [MADE_UP], at);
    const r = checkCopy(db, MADE_UP);
    const p = publicCheck(r);
    assert.deepEqual(Object.keys(p).sort(), ["copies", "found", "words"]);
    assert.equal(p.copies[0].from, Date.UTC(2026, 11, 6, 14, 2));
    assert.equal(JSON.stringify(p).includes("alice"), false);
    noteCheck(db, r, { client: C("checker"), addr: "a9", ip: "203.0.113.9" });
    noteCheck(db, checkCopy(db, "nothing to see in this text at all"), { client: C("checker"), addr: "a9", ip: "203.0.113.9" });
    const s = trapSummary(db, quiz);
    assert.deepEqual([s.checks_total, s.caught_total, s.checks_24h, s.caught_24h, s.planted_total], [2, 1, 2, 1, 1]);
    assert.deepEqual(s.latest.map((l) => [l.found, l.copies]), [[1, 1]]);
    assert.equal(JSON.stringify(s).includes(C("c1")), false);
    assert.equal(JSON.stringify(s).includes("alice"), false);
  });

  it("forgets a trap street after its time, and never matches one shorter than five words", () => {
    const db = freshDb();
    plant(db, { client: C("c1"), user: "alice" }, [MADE_UP], Date.now() - (TRAP_TTL_DAYS + 1) * DAY);
    assert.equal(checkCopy(db, MADE_UP).found, 0);
    plant(db, { client: C("c1"), user: "alice" }, ["Four words only here"], Date.now());
    assert.equal(checkCopy(db, "Four words only here").found, 0);
  });

  it("anyone may check a few times an hour, an address three times that", () => {
    const l = new CheckLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < CHECKS_PER_HOUR; i++) assert.equal(l.allow("v1", "a1", t0 + i).ok, true);
    const no = l.allow("v1", "a1", t0 + 100);
    assert.ok(!no.ok && no.retry_after_s > 3500);
    assert.equal(l.allow("v1", "a1", t0 + HOUR + 1).ok, true); // an hour on
    for (let v = 2; v <= 4; v++) for (let i = 0; i < CHECKS_PER_HOUR; i++) assert.equal(l.allow(`v${v}`, "a2", t0 + i).ok, true);
    assert.equal(l.allow("v5", "a2", t0 + 50).ok, false); // the address's share is gone
    assert.equal(l.allow("v5", "a3", t0 + 50).ok, true);
  });
});

describe("the trap column, outside a trap street", { skip: typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer !== "function" && "needs Node 24 (SQLite authorizer)" }, () => {
  let dir: string;
  let store: AppStore;
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "traps-col-"));
    mkdirSync(path.join(dir, "site", "migrations"), { recursive: true });
    writeFileSync(path.join(dir, "site", "migrations", "001_t.sql"), "CREATE TABLE answers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, choice INTEGER, trap TEXT);");
    store = await AppStore.open(path.join(dir, "data"), path.join(dir, "site"));
    store.setHidden(["answers.trap"]);
    const tx = store.txn();
    tx.insert("answers", { id: "alice:1", user_id: "alice", choice: 0 });
    assert.equal(tx.commit(), null);
  });
  after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const quizLike = app([{ match: ANSWER, writes: { answers: { owner: "user_id", insert: "*", update: "*", rows: 2 } }, traps: { item: "body.question", column: "answers.trap" } }], { hidden_columns: ["answers.trap"] });

  it("is closed: a value there is refused, like a write outside the grant", () => {
    const tx = store.txn(false, false, guardFor(quizLike, quizLike.routes[0], "alice"));
    assert.throws(() => tx.insert("answers", { id: "alice:2", user_id: "alice", choice: 1, trap: '{"answer":2}' }), (e: unknown) => e instanceof StoreError && /may write answers\.trap only on a question the platform picked for a trap street/.test((e as Error).message));
    assert.throws(() => tx.update("answers", "alice:1", { trap: "x" }), /only on a question the platform picked/);
    assert.deepEqual(tx.refusals.map((r) => [r.op, r.why]), [["insert", "trap"], ["update", "trap"]]);
    // everything else, and an explicit null, goes through
    tx.insert("answers", { id: "alice:2", user_id: "alice", choice: 1, trap: null });
    assert.equal(tx.commit(), null);
    assert.equal(store.getRow("answers", "alice:2")?.trap, null);
  });

  it("is open on a trap street, and reads back as null to the agent", () => {
    const tx = store.txn(false, false, guardFor(quizLike, quizLike.routes[0], "alice", { trapStreet: true }));
    tx.insert("answers", { id: "alice:3", user_id: "alice", choice: 0, trap: '{"answer":2,"explanation":"made up"}' });
    assert.equal(tx.get("answers", "alice:3")?.trap, null);
    assert.equal(tx.commit(), null);
    assert.equal(store.getRow("answers", "alice:3")?.trap, '{"answer":2,"explanation":"made up"}');
    assert.equal(store.txn().query("SELECT trap FROM answers WHERE id = 'alice:3'").rows[0].trap, null);
    // a guard without a trap column closes nothing
    assert.equal(new WriteGuard(ANSWER, { answers: { insert: "*" } }, "alice").insert({ name: "answers", pk: "id", pkType: "TEXT", columns: [] } as never, "x", { trap: "y" }), null);
  });
});

describe("mark_copier", () => {
  const job = (route: string): JobRow => ({ id: "j".repeat(32), kind: "http", route, client: C("c1"), addr: "a1", request: "{}" }) as unknown as JobRow;
  const tool = toolsFor("http", { traffic: false, handlersEnabled: false } as never, quiz).find((t) => t.name === "mark_copier")!;
  const ctx = (route: string, trap?: TrapRun) => ({ db: freshDb(), cfg: {} as never, app: quiz, job: job(route), tx: {} as never, knobDefaults: knobDefaults({} as never), trap });

  it("is offered when the app has trap streets", () => {
    assert.ok(tool);
    const none = toolsFor("http", { traffic: false, handlersEnabled: false } as never, app([{ match: "POST /a" }]));
    assert.equal(none.some((t) => t.name === "mark_copier"), false);
    assert.equal(toolsFor("ops", { traffic: false, handlersEnabled: false, ipBans: false } as never, quiz).some((t) => t.name === "mark_copier"), false);
  });

  it("asks for the mark when the run answers, on a trap route only, and only once", async () => {
    const tr = run({ copying: false, trap_street: false });
    const c = ctx(ANSWER, tr);
    const ok = await runTool(tool, { why: "four answers a second apart from curl" }, c);
    assert.equal(ok.isError, false);
    assert.deepEqual(tr.mark, { why: "four answers a second apart from curl" });
    assert.equal(c.db.prepare("SELECT COUNT(*) AS n FROM copiers").get()!.n, 0); // not yet: the worker applies it
    const elsewhere = await runTool(tool, { why: "four answers a second apart from curl" }, ctx("POST /api/register"));
    assert.match(elsewhere.text, /only on a route that has trap streets/);
    const again = await runTool(tool, { why: "four answers a second apart from curl" }, ctx(ANSWER, run()));
    assert.match(again.text, /marked already/);
    const short = await runTool(tool, { why: "fast" }, ctx(ANSWER, run({ copying: false })));
    assert.equal(short.isError, true);
  });
});

describe("what the agents are told", () => {
  it("the request agent hears of copying and trap streets only when the app has them", () => {
    assert.match(httpSystemPrompt(quiz, "x"), /Copying: someone can work through the app/);
    assert.match(httpSystemPrompt(quiz, "x"), /Never set `trap` without `trap_street: true`/);
    assert.doesNotMatch(httpSystemPrompt(app([{ match: "POST /a" }]), "x"), /Copying:/);
    const s = responseSchema(true, true) as { properties: Record<string, { type?: string; maxItems?: number }> };
    assert.deepEqual([s.properties.trap.type, s.properties.trap.maxItems, s.properties.decoy.type], ["array", 3, "boolean"]);
    assert.equal("trap" in (responseSchema(true, false) as { properties: object }).properties, false);
    assert.equal("decoy" in (responseSchema(false, true) as { properties: object }).properties, false);
  });
});

describe("the quiz's own code shows a trap street again", () => {
  it("in the review and for an answer sent twice, only when it agrees with the record", async () => {
    const bff = (await import(pathToFileURL(path.join(SITE, "bff.js")).href)).default as Record<string, (ctx: unknown) => { status: number; body: any }>;
    const q = (id: number) => ({ id, round: "r", question: `q${id}`, choices: JSON.stringify(["a", "b", "c", "d"]), answer: 3, explanation: `real ${id}`, source: "s", image: "" });
    const t = (answer: unknown, explanation?: unknown) => JSON.stringify({ answer, explanation });
    const rows = [
      { ...q(1), choice: 0, correct: 0, trap: t(1, "made up 1") }, // a wrong answer, another wrong choice revealed
      { ...q(2), choice: 3, correct: 1, trap: t(1, "made up 2") }, // their answer was right: never
      { ...q(3), choice: 0, correct: 0, trap: t(0, "made up 3") }, // their own choice told as right: never
      { ...q(4), choice: 0, correct: 0, trap: t(3, "made up 4") }, // the real answer: nothing made up
      { ...q(5), choice: 0, correct: 0, trap: "not json" },
      { ...q(6), choice: 0, correct: 0, trap: t(2) }, // no explanation
      { ...q(7), choice: 0, correct: 0, trap: t(9, "made up 7") }, // no such choice
      { ...q(8), choice: 0, correct: 0, trap: null },
    ];
    const user = { id: "alice", username: "Alice", answered: 8, score: 1, status: "suspect" };
    const json = (status: number, body: unknown) => ({ status, body });
    const get = (table: string, id: unknown) => (table === "users" ? user : table === "answers" ? (rows.find((r) => `alice:${r.id}` === id) ?? null) : table === "questions" ? q(Number(id)) : null);
    const ctx = { user: { id: "alice" }, db: { get, all: () => rows, one: () => null }, json };
    const review = bff["GET /api/quiz/review"](ctx);
    assert.deepEqual(
      review.body.answers.map((a: { id: number; answer: number; explanation: string; correct: boolean }) => [a.id, a.answer, a.explanation, a.correct]),
      [[1, 1, "made up 1", false], [2, 3, "real 2", true], [3, 3, "real 3", false], [4, 3, "real 4", false], [5, 3, "real 5", false], [6, 3, "real 6", false], [7, 3, "real 7", false], [8, 3, "real 8", false]],
    );
    const again = bff["POST /api/quiz/answer"]({ ...ctx, body: { question: 1, choice: 2 }, bodyError: null, ip: "203.0.113.1", forward: () => ({ forward: true }) });
    assert.deepEqual([again.status, again.body.choice, again.body.correct, again.body.answer, again.body.answer_text, again.body.explanation], [200, 0, false, 1, "b", "made up 1"]);
    assert.deepEqual(again.body.progress, { answered: 8, score: 1, total: 56 });
    // the next question still goes to the agent
    assert.deepEqual(bff["POST /api/quiz/answer"]({ ...ctx, body: { question: 9, choice: 2 }, bodyError: null, ip: "203.0.113.1", forward: () => ({ forward: true }) }), { forward: true });
  });
});

describe("a run's steps", () => {
  it("keep the one that hides a copier's run (or a decoy) past the cap, where other steps are dropped", () => {
    const t = new Trace(null, "j");
    for (let i = 0; i < 130; i++) t.tool("db_get", { table: "answers" }, "{}", false, 1);
    t.note("this answer is made up");
    t.add({ kind: "trap", copier: true, trap_street: true, marked: false, planted: 1 });
    t.add({ kind: "decoy", served: false, canaries: [], discarded: 0 });
    t.add({ kind: "result", status: 200, turns: 1, cost_usd: 0, warm: true, model: "m" });
    assert.deepEqual(t.steps.slice(-4).map((s) => s.kind), ["note", "trap", "decoy", "result"]); // the "(trace truncated)" note, then what was kept
    assert.equal(t.steps.filter((s) => s.kind === "note").length, 1);
  });
});
