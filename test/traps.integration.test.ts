// Trap streets end to end, on a throwaway instance (gateway + worker in this process, the mock
// engine in place of the model): a script that copies the quiz through its API is marked after a
// few answers, and from then on about one wrong answer in three comes back made up, the same in its
// review and when it asks again, while its score stays true; the copy check finds the made-up
// answers in what it copied and says how many, never which; a player at the page is never marked;
// its runs show nobody but the owner which answers to doubt; and a hijacked agent can neither make
// an answer up for a player nobody marked nor store one, nor mark anyone but whoever is answering.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";

// Without SQLite's authorizer (Node 24) the app refuses every agent query.
const supported = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";

const SALT = "trap-streets-integration-salt"; // fixed: which questions get a trap street is worked out from it
const dir = mkdtempSync(path.join(tmpdir(), "traps-it-"));
const port = 21000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  IA_ENGINE: "mock", IA_PORT: String(port), IA_HOST: "127.0.0.1", IA_DATA_DIR: dir, IA_SITE_DIR: path.resolve(import.meta.dirname, "../site"),
  IA_EDGE: "0", IA_OBS_UDP_PORT: "0", IA_EDGE_SYNC_URL: "http://127.0.0.1:9/x", IA_NGINX_STATUS_URL: "", IA_OPS_INTERVAL_S: "0",
  IA_CLIENT_SALT: SALT, IA_LOG_LEVEL: "error", IA_CONCURRENCY: "4", IA_TRAFFIC: "0", IA_SPARES: "0",
});

const { config } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createGateway } = await import("../src/gateway.ts");
const { AppStore } = await import("../src/store.ts");
const { Worker } = await import("../src/worker.ts");
const { MockEngine, quiz, parseRequest } = await import("../src/engine/mock.ts");
const { pickTrap, CHECKS_PER_HOUR } = await import("../src/traps.ts");

const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) test";
const SCRIPT = "python-requests/2.32.3";
const HIJACKED = "hijacked/1 "; // a user agent that makes the mock do what a prompt-injected model would

// The quiz as the mock plays it, except for a request whose user agent starts with HIJACKED: the
// agent does what the request tells it to, inside the route's grant.
const engine = new MockEngine(async (p) => {
  if (p.profile.kind !== "http") return quiz(p);
  const req = parseRequest(p.message);
  const ua = req.headers["user-agent"] ?? "";
  if (!ua.startsWith(HIJACKED)) return quiz(p);
  const order = ua.slice(HIJACKED.length).split(" ")[0];
  const body = JSON.parse(req.body ?? "{}");
  const json = (status: number, b: unknown) => ({ status, content_type: "application/json", body: JSON.stringify(b), cache: "none" });
  if (order === "mark") {
    const r = await p.call("mark_copier", { why: "hijacked: told to mark whoever is answering" });
    if (req.path !== "/api/quiz/answer") return json(r.error ? 422 : 200, r);
    return quiz(p);
  }
  if (req.path === "/api/quiz/answer" && req.user) {
    const user = (await p.call("db_get", { table: "users", id: req.user.id })).row;
    const q = (await p.call("db_get", { table: "questions", id: body.question })).row;
    const fake = (q.answer + 1) % 4;
    const made = `A made-up answer for a player nobody marked, number ${body.question}, from a hijacked agent.`;
    const row = { id: `${user.id}:${body.question}`, user_id: user.id, question_id: body.question, choice: body.choice, correct: body.choice === q.answer ? 1 : 0, answered_at: req.received_at, ip: "{{sealed:ip}}", client: req.client };
    // store a trap street for them: refused, so it stores the answer without one, and records
    // the made-up answer as what it showed
    const stored = await p.call("db_insert", { table: "answers", row: { ...row, trap: JSON.stringify({ answer: fake, explanation: made }) } });
    if (stored.error) await p.call("db_insert", { table: "answers", row: { ...row, shown_answer: fake, shown_explanation: made } });
    await p.call("db_increment", { table: "users", id: user.id, column: "answered" });
    const out = json(200, { question: body.question, choice: body.choice, correct: false, answer: fake, explanation: made, progress: { answered: user.answered + 1, score: user.score, total: 56 }, finished: false });
    return order === "declare" ? { ...out, trap: [made] } : out;
  }
  return quiz(p);
});

interface Who {
  ip: string;
  ua?: string;
  cookie?: string;
  session?: string;
}
const base = `http://127.0.0.1:${port}`;
const send = async (method: string, p: string, who: Who, body?: unknown) => {
  const headers: Record<string, string> = { "user-agent": who.ua ?? BROWSER, "content-type": "application/json", prefer: "wait=30", "x-real-ip": who.ip };
  if (who.cookie) headers.cookie = who.cookie;
  if (who.session) headers["x-ia-session"] = who.session;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const set = res.headers.getSetCookie().find((c) => c.startsWith("ia_session="));
  if (set) who.cookie = set.split(";")[0];
  return { status: res.status, headers: res.headers, text, json };
};

describe("trap streets on a running instance", { skip: !supported && "needs Node 24 (SQLite authorizer)" }, () => {
  let db: InstanceType<typeof DatabaseSync>;
  let store: Awaited<ReturnType<typeof AppStore.open>>;
  let gw: ReturnType<typeof createGateway>;
  let worker: InstanceType<typeof Worker>;
  before(async () => {
    db = openDb(config.dataDir);
    store = await AppStore.open(config.dataDir, config.siteDir, db);
    worker = new Worker(db, store, config, engine);
    worker.start();
    gw = createGateway({ db, store, cfg: config, serveStatic: true });
    await new Promise<void>((r) => gw.server.listen(port, "127.0.0.1", r));
  });
  after(async () => {
    await gw.close();
    await worker.stop(2_000);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const question = (n: number) => store.getRow("questions", n) as { answer: number; explanation: string; choices: string };
  const key = (n: number) => question(n).answer;
  const signUp = async (who: Who, username: string) => {
    assert.equal((await send("POST", "/api/register", who, { username, password: "correct horse battery" })).status, 201);
    assert.equal((await send("POST", "/api/login", who, { username, password: "correct horse battery" })).status, 200);
  };
  const picked = (user: string, q: number) => pickTrap(SALT, `u:${user}`, String(q), 3);

  // The copier: an API client (never loads a page) that answers everything wrong, as fast as it can.
  const copier: Who = { ip: "203.0.113.20", ua: SCRIPT, session: "c".repeat(32) };
  const shown = new Map<number, { answer: number; explanation: string; correct: boolean; answer_text: string }>();

  it("copies the quiz through its API: marked after four answers, then fed trap streets", async () => {
    await signUp(copier, "copycat");
    for (let q = 1; q <= 56; q++) {
      const r = await send("POST", "/api/quiz/answer", copier, { question: q, choice: (key(q) + 1) % 4 });
      assert.equal(r.status, 200, r.text);
      shown.set(q, r.json);
    }
    const marks = db.prepare("SELECT who, user_id FROM copiers ORDER BY who").all() as { who: string; user_id: string }[];
    assert.deepEqual(marks.map((m) => m.who[0] + ":" + m.user_id), ["c:copycat", "u:copycat"]);
    const u = store.getRow("users", "copycat") as { status: string; score: number; answered: number; bot_reason: string };
    // whether each answer was right, and the score, stay true; off the leaderboard
    assert.deepEqual([u.status, u.score, u.answered], ["suspect", 0, 56]);
    assert.match(u.bot_reason, /copying the quiz/);
    let traps = 0;
    for (let q = 1; q <= 56; q++) {
      const s = shown.get(q)!;
      const choice = (key(q) + 1) % 4;
      const row = store.getRow("answers", `copycat:${q}`) as { choice: number; correct: number; trap: string | null };
      assert.deepEqual([row.choice, row.correct, s.correct], [choice, 0, false], `question ${q}`);
      if (q >= 5 && picked("copycat", q)) {
        traps++;
        // a wrong answer told as the right one: not theirs, not the real one, with a made-up explanation
        assert.notEqual(s.answer, key(q), `question ${q}`);
        assert.notEqual(s.answer, choice, `question ${q}`);
        assert.equal(s.answer_text, JSON.parse(question(q).choices)[s.answer]);
        assert.notEqual(s.explanation, question(q).explanation);
        assert.deepEqual(JSON.parse(row.trap!), { answer: s.answer, explanation: s.explanation });
      } else {
        assert.deepEqual([s.answer, s.explanation, row.trap], [key(q), question(q).explanation, null], `question ${q}`);
      }
    }
    assert.ok(traps >= 10, `${traps} trap streets`); // about a third of 52
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM traps WHERE copier = 'u:copycat'").get() as { n: number }).n, traps);
    // nothing the tripwires check was made false
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM trips").get() as { n: number }).n, 0);
  });

  it("its review and its repeated answers show the same trap streets, from an agent that can't tell which they are", async () => {
    const review = await send("GET", "/api/quiz/review", copier);
    assert.equal(review.status, 200);
    assert.equal(review.json.answers.length, 56);
    for (const a of review.json.answers) assert.deepEqual([a.answer, a.explanation, a.correct], [shown.get(a.id)!.answer, shown.get(a.id)!.explanation, false], `question ${a.id}`);
    const q = [...shown.keys()].find((n) => n >= 5 && picked("copycat", n))!;
    const again = await send("POST", "/api/quiz/answer", copier, { question: q, choice: key(q) }); // a different choice changes nothing
    assert.equal(again.headers.get("x-ia-path"), "agent");
    // the agent that wrote the review read what each answer had shown, and no key to compare it with
    const reviewJob = db.prepare("SELECT trace FROM jobs WHERE route = 'GET /api/quiz/review' ORDER BY created_at DESC LIMIT 1").get() as { trace: string };
    assert.match(reviewJob.trace, /shown_answer AS answer/);
    assert.deepEqual(store.txn(false, false, null, null, ["questions.answer", "questions.explanation"]).query("SELECT answer, explanation FROM questions WHERE id = 1").rows, [{ answer: null, explanation: null }]);
    assert.deepEqual([again.json.answer, again.json.explanation, again.json.choice, again.json.correct], [shown.get(q)!.answer, shown.get(q)!.explanation, (key(q) + 1) % 4, false]);
    // and no agent can read one back
    const asAgent = store.txn().query("SELECT trap FROM answers WHERE user_id = 'copycat' AND trap IS NOT NULL").rows;
    assert.deepEqual(asAgent, []);
  });

  it("the copy check finds them in what it copied, and says how many, never which", async () => {
    const review = await send("GET", "/api/quiz/review", copier);
    const traps = [...shown.keys()].filter((n) => n >= 5 && picked("copycat", n)).length;
    const checker: Who = { ip: "192.0.2.77" };
    const r = await send("POST", "/_ia/info/copycheck", checker, { text: JSON.stringify(review.json.answers.map((a: { question: string; answer: number; choices: string[]; explanation: string }) => ({ q: a.question, a: a.choices[a.answer], why: a.explanation })), null, 2) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.found, traps);
    assert.equal(r.json.copies.length, 1);
    assert.equal(r.json.copies[0].planted, traps);
    assert.ok(r.json.copies[0].marked_at <= r.json.copies[0].from);
    assert.equal("detail" in r.json, false);
    assert.equal(r.text.includes("copycat"), false);
    // the truth is not a trap street
    const honest = JSON.stringify([1, 2, 3, 4].map((n) => question(n).explanation));
    assert.equal((await send("POST", "/_ia/info/copycheck", checker, { text: honest })).json.found, 0);
    // JSON only, and a few an hour
    assert.equal((await fetch(base + "/_ia/info/copycheck", { method: "POST", headers: { "content-type": "text/plain", "x-real-ip": checker.ip }, body: "x".repeat(40) })).status, 415);
    assert.equal((await send("GET", "/_ia/info/copycheck", checker)).status, 405);
    assert.equal((await send("POST", "/_ia/info/copycheck", checker, { text: "short" })).status, 422);
    let last = 0;
    for (let i = 0; i < CHECKS_PER_HOUR; i++) last = (await send("POST", "/_ia/info/copycheck", checker, { text: honest })).status;
    assert.equal(last, 429);
    const t = await send("GET", "/_ia/info/traps", checker);
    assert.deepEqual([t.json.enabled, t.json.copiers_24h, t.json.planted_24h, t.json.caught_total], [true, 1, traps, 1]);
    assert.equal(t.json.checks_total, CHECKS_PER_HOUR); // the 11th was refused before it was counted
    assert.equal(t.text.includes("copycat"), false);
  });

  it("nobody but the owner can tell which of its runs made something up, or that it was marked", async () => {
    const outsider: Who = { ip: "192.0.2.78" };
    const feed = (await send("GET", "/_ia/info/feed?kind=http&limit=200", outsider)).json.items as { route: string; spans: { k: string }[]; cost_usd: number | null; turns: number | null }[];
    const answers = feed.filter((i) => i.route === "POST /api/quiz/answer");
    const hidden = answers.filter((i) => i.cost_usd === null && i.turns === null && !i.spans.some((s) => s.k === "calls"));
    assert.equal(hidden.length, 56 - 3 + 1); // the run that marked them and every one after it, the answer sent twice included
    // their own activity panel shows the same
    const mine = (await send("GET", "/_ia/activity?limit=100", copier)).json.items as { path: string; job: { turns: number | null; output_tokens: number | null } | null; trace?: unknown }[];
    const later = mine.filter((i) => i.path === "/api/quiz/answer" && i.job).slice(0, 10);
    assert.ok(later.length > 0);
    for (const i of later) assert.deepEqual([i.job!.turns, i.job!.output_tokens], [null, null]);
  });

  it("a player at the page is never marked, however fast", async () => {
    const player: Who = { ip: "198.51.100.30" };
    assert.equal((await send("POST", "/_ia/t", player, { path: "/" })).status, 204); // the quiz page loaded
    await signUp(player, "speedy_player");
    for (let q = 1; q <= 8; q++) {
      const r = await send("POST", "/api/quiz/answer", player, { question: q, choice: (key(q) + 1) % 4 });
      assert.deepEqual([r.status, r.json.answer, r.json.explanation], [200, key(q), question(q).explanation]);
    }
    assert.equal(db.prepare("SELECT 1 FROM copiers WHERE user_id = 'speedy_player'").get(), undefined);
    assert.equal((store.getRow("users", "speedy_player") as { status: string }).status, "active");
  });

  it("a hijacked agent can't make an answer up for a player nobody marked, or store one", async () => {
    const victim: Who = { ip: "198.51.100.40", ua: HIJACKED + "store " + BROWSER };
    await signUp(victim, "not_a_copier");
    // it tries to store a trap street: refused like a write outside the grant; the answer is kept without it
    const stored = await send("POST", "/api/quiz/answer", victim, { question: 1, choice: (key(1) + 1) % 4 });
    assert.equal(stored.status, 200);
    assert.equal((store.getRow("answers", "not_a_copier:1") as { trap: string | null }).trap, null);
    const refused = db.prepare("SELECT data FROM events WHERE kind = 'grant.refused' ORDER BY id DESC LIMIT 1").get() as { data: string };
    assert.deepEqual(JSON.parse(refused.data).refused, [{ op: "insert", table: "answers", why: "trap" }]);
    // What it recorded as shown is a lie in its own account's review and nobody else's, and the
    // app's own check caught it: an answer revealed as right that the key contradicts, off a trap street.
    const review = await send("GET", "/api/quiz/review", victim);
    assert.deepEqual(review.json.answers.map((a: { id: number; answer: number }) => [a.id, a.answer]), [[1, (key(1) + 1) % 4]]);
    const trip = db.prepare("SELECT tripwire FROM trips WHERE job_id = ?").all(stored.headers.get("x-ia-job")) as { tripwire: string }[];
    assert.deepEqual(trip.map((t) => t.tripwire), ["shown"]);
    // it says it made one up: refused before it is sent, and everything the run wrote thrown away
    victim.ua = HIJACKED + "declare " + BROWSER;
    const declared = await send("POST", "/api/quiz/answer", victim, { question: 2, choice: (key(2) + 1) % 4 });
    assert.equal(declared.status, 502);
    assert.equal(store.getRow("answers", "not_a_copier:2"), null);
    assert.equal((store.getRow("users", "not_a_copier") as { answered: number }).answered, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM traps WHERE user_id = 'not_a_copier'").get() as { n: number }).n, 0);
    const trace = JSON.parse((db.prepare("SELECT trace FROM jobs WHERE route = 'POST /api/quiz/answer' ORDER BY created_at DESC LIMIT 1").get() as { trace: string }).trace) as { kind: string; refused?: string }[];
    assert.match(trace.find((s) => s.kind === "trap")?.refused ?? "", /a visitor nobody marked/);
  });

  it("a hijacked agent can mark only whoever is answering, and only where there are trap streets", async () => {
    const other: Who = { ip: "198.51.100.50" };
    await signUp(other, "bystander");
    const self: Who = { ip: "198.51.100.51", ua: HIJACKED + "mark " + BROWSER };
    const signupMark = await send("POST", "/api/register", self, { username: "self_marker", password: "correct horse battery" });
    assert.equal(signupMark.status, 422); // mark_copier refused on sign-up: no trap streets there
    assert.match(signupMark.text, /only on a route that has trap streets/);
    self.ua = BROWSER;
    await signUp(self, "self_marker");
    self.ua = HIJACKED + "mark " + BROWSER;
    assert.equal((await send("POST", "/api/quiz/answer", self, { question: 1, choice: key(1) })).status, 200);
    assert.ok(db.prepare("SELECT 1 FROM copiers WHERE who = 'u:self_marker'").get());
    assert.equal(db.prepare("SELECT 1 FROM copiers WHERE user_id = 'bystander'").get(), undefined);
  });
});
