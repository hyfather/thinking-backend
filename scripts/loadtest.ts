// Load generator for the quiz: visitor sessions, not hammered URLs.
//
//   npm run loadtest -- --target http://127.0.0.1:18080 --events 10
//   npm run loadtest -- --target http://127.0.0.1:18080 --events 200 --concurrency 20 --rate 5 --seed 42
//
// A session loads the page and its assets as the frontend does, then either just
// looks around (leaderboard, /info) or registers, logs in and answers some questions
// with a reader's pauses in between. A few sessions send what the agent should
// refuse: a bad login, a malformed body, an answer without a session.
//
// Every request to the app is one agent run, a lookup or a refusal as much as an answer
// (only a leaderboard a model already answered comes from a cache). Against the real engine that
// costs money and writes real accounts, so the script refuses a target that is not
// local or is not running the mock engine unless you pass --yes.
//
// Start an isolated mock instance to aim it at:
//   IA_ENGINE=mock IA_PORT=18080 IA_DATA_DIR=$(mktemp -d) IA_EDGE=0 IA_OBS_UDP_PORT=0 \
//     IA_EDGE_SYNC_URL=http://127.0.0.1:9/x IA_NGINX_STATUS_URL=http://127.0.0.1:9/x \
//     IA_OPS_INTERVAL_S=0 IA_MOCK_DELAY_MS=400 npm run dev
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

const { values: arg } = parseArgs({
  options: {
    target: { type: "string", default: "http://127.0.0.1:18080" },
    events: { type: "string", default: "10" }, // sessions
    concurrency: { type: "string", default: "8" },
    rate: { type: "string", default: "2" }, // mean session arrivals per second
    answers: { type: "string", default: "8" }, // most questions one player answers
    think: { type: "string", default: "1" }, // think-time multiplier (0 = no pauses)
    timeout: { type: "string", default: "60" }, // seconds per request
    seed: { type: "string" },
    json: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (arg.help) {
  console.log(`usage: npm run loadtest -- [options]
  --target URL       instance to load (default http://127.0.0.1:18080)
  --events N         visitor sessions to run (default 10)
  --concurrency C    sessions in flight at once (default 8)
  --rate R           mean session arrivals per second (default 2)
  --answers N        most questions one player answers (default 8)
  --think X          think-time multiplier; 0 removes the pauses (default 1)
  --timeout S        seconds before a request counts as timed out (default 60)
  --seed S           repeat the same sessions
  --json             print the report as JSON
  --yes              allow a target that is not local or not the mock engine`);
  process.exit(0);
}
const num = (name: "events" | "concurrency" | "rate" | "answers" | "think" | "timeout", min: number) => {
  const v = Number(arg[name]);
  if (!Number.isFinite(v) || v < min) {
    console.error(`--${name} must be a number >= ${min}`);
    process.exit(2);
  }
  return v;
};
const TARGET = String(arg.target).replace(/\/$/, "");
const EVENTS = num("events", 1), CONCURRENCY = num("concurrency", 1), RATE = num("rate", 0.01), MAX_ANSWERS = Math.min(56, num("answers", 0)), THINK = num("think", 0), TIMEOUT_MS = num("timeout", 1) * 1000;

// ---- deterministic randomness ----
let state = [...(arg.seed ?? randomBytes(8).toString("hex"))].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0, 0x9e3779b9) || 1;
const rnd = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 4294967296;
};
const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A person's pause: lognormal around `median` seconds.
const pause = (median: number) => sleep(THINK * median * 1000 * Math.exp(Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()) * 0.5));
const RUN = randomBytes(3).toString("hex"); // keeps usernames from one run apart from the next

const AGENTS = [
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
];
const NAMES = ["ada", "grace", "linus", "margaret", "dennis", "barbara", "ken", "radia", "alan", "hedy", "tim", "joan", "vint", "frances", "guido", "shafi"];

// ---- measurements ----
interface RouteStat {
  n: number;
  status: Record<string, number>;
  via: Record<string, number>;
  ms: number[];
}
const routes = new Map<string, RouteStat>();
const totals = { sessions: 0, requests: 0, timeouts: 0, network: 0, registered: 0, register_refused: 0, logins: 0, answers: 0, correct: 0, answer_errors: 0, tickets: 0, refused_as_expected: 0, unexpected: [] as string[] };
const routeOf = (method: string, path: string) => `${method} ${path.replace(/\?.*$/, "").replace(/^\/_ia\/jobs\/.*/, "/_ia/jobs/:id").replace(/^\/quiz\/q\d+\.jpg$/, "/quiz/qNN.jpg")}`;

interface Reply {
  status: number;
  body: any;
  via: string;
}
class Visitor {
  agent = pick(AGENTS);
  session = randomBytes(16).toString("hex");
  cookie = "";

  // One request, following the gateway's 202 + poll protocol like the page does.
  async call(method: string, path: string, body?: unknown, raw?: string): Promise<Reply> {
    const name = routeOf(method, path);
    const t0 = performance.now();
    let url = path, init: RequestInit = { method, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) };
    const base: Record<string, string> = { "user-agent": this.agent, "x-ia-session": this.session, accept: "application/json", prefer: "wait=6" };
    if (init.body !== undefined) (base["content-type"] = "application/json"), (base["idempotency-key"] = randomBytes(16).toString("hex"));
    let reply: Reply = { status: 0, body: null, via: "" };
    for (let hop = 0; hop < 30; hop++) {
      totals.requests++;
      let res: Response;
      try {
        res = await fetch(TARGET + url, { ...init, headers: { ...base, ...(this.cookie ? { cookie: this.cookie } : {}) }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
      } catch (e) {
        (e as Error).name === "TimeoutError" ? totals.timeouts++ : totals.network++;
        break;
      }
      for (const c of res.headers.getSetCookie()) {
        if (!c.startsWith("ia_session=")) continue;
        this.cookie = /Max-Age=0/.test(c) ? "" : c.split(";")[0];
      }
      const text = await res.text().catch(() => "");
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* a page, an image, an nginx error */
      }
      reply = { status: res.status, body: json, via: res.headers.get("x-ia-path") ?? (res.headers.get("x-cache") === "HIT" ? "edge" : "") };
      if (res.status === 202 && json?.status === "pending" && typeof json.poll === "string" && !res.headers.has("x-ia-path")) {
        url = json.poll + "?wait=10";
        init = { method: "GET" };
        continue;
      }
      break;
    }
    const s = routes.get(name) ?? { n: 0, status: {}, via: {}, ms: [] };
    s.n++;
    s.status[reply.status || "none"] = (s.status[reply.status || "none"] ?? 0) + 1;
    if (reply.via) s.via[reply.via] = (s.via[reply.via] ?? 0) + 1;
    s.ms.push(performance.now() - t0);
    routes.set(name, s);
    return reply;
  }

  // The page and what it loads, then what its scripts ask for on boot.
  async openQuiz(): Promise<void> {
    await this.call("GET", "/");
    await Promise.all(["/app.css", "/quiz.css", "/status.js", "/inspector.js", "/quiz.js", "/track.js"].map((a) => this.call("GET", a)));
    await Promise.all([this.call("GET", "/api/me"), this.call("GET", "/api/leaderboard"), this.call("GET", "/_ia/activity?limit=40"), this.call("POST", "/_ia/t", { path: "/", timezone: "UTC" })]);
  }
}

function expect(what: string, got: Reply, want: number[]): void {
  if (want.includes(got.status)) return;
  if (totals.unexpected.length < 12) totals.unexpected.push(`${what}: wanted ${want.join("/")}, got ${got.status || "no answer"}${got.body?.error ? ` (${got.body.error})` : ""}`);
}

// ---- the three kinds of session ----
async function player(v: Visitor, i: number): Promise<void> {
  await v.openQuiz();
  await pause(6); // reads the page, types a name and a password
  const username = `${pick(NAMES)}_${RUN}${i}`.slice(0, 20);
  const password = randomBytes(9).toString("base64url");
  const reg = await v.call("POST", "/api/register", { username, password });
  if (reg.status !== 201) {
    totals.register_refused++;
    return expect("register", reg, [201, 409, 422, 429]);
  }
  totals.registered++;
  const login = await v.call("POST", "/api/login", { username, password });
  expect("login", login, [200]);
  if (login.status !== 200) return;
  totals.logins++;
  const n = Math.round(rnd() * MAX_ANSWERS);
  for (let k = 0; k < n; k++) {
    const q = await v.call("GET", "/api/quiz");
    expect("next question", q, [200]);
    if (!q.body?.question) return;
    if (q.body.question.image) await v.call("GET", q.body.question.image);
    await pause(7); // looks at the picture, reads four choices
    const a = await v.call("POST", "/api/quiz/answer", { question: q.body.question.id, choice: Math.floor(rnd() * 4) });
    if (a.status === 200 && typeof a.body?.correct === "boolean") {
      totals.answers++;
      if (a.body.correct) totals.correct++;
    } else {
      totals.answer_errors++;
      expect("answer", a, [200]);
    }
    await pause(3); // reads the explanation
  }
  if (rnd() < 0.3) await v.call("GET", "/api/quiz/review");
  await v.call("GET", "/api/leaderboard");
  if (rnd() < 0.15) await ticket(v, pick(["The picture for this question won't load.", "Answers are taking a while to come back.", "I think the answer to the last question is wrong."]));
  if (rnd() < 0.2) await v.call("POST", "/api/logout", {});
}

// Writes to the support desk (POST /api/support): an agent answers it.
async function ticket(v: Visitor, message: string): Promise<void> {
  await pause(5); // writes it
  const r = await v.call("POST", "/api/support", { message });
  if (r.status === 200 && typeof r.body?.reply === "string") totals.tickets++;
  else expect("support ticket", r, [200]);
}

async function browser(v: Visitor): Promise<void> {
  await v.openQuiz();
  await pause(4);
  if (rnd() < 0.6) {
    await v.call("GET", "/info");
    await Promise.all(["/info.css", "/info.js", "/_ia/assets/charts.js", "/_ia/assets/charts.css"].map((a) => v.call("GET", a)));
    await Promise.all([v.call("GET", "/_ia/info/overview"), v.call("GET", "/_ia/info/feed?kind=http"), v.call("GET", "/_ia/info/agent?range=86400"), v.call("GET", "/_ia/info/series?range=86400")]);
    await pause(8);
    await v.call("GET", "/_ia/info/feed?kind=http");
  }
  if (rnd() < 0.3) await v.call("GET", "/credits");
  await v.call("GET", "/api/leaderboard");
  if (rnd() < 0.1) await ticket(v, "How does this site work without a backend?");
}

// What the agent should turn away: nothing else is there to.
async function confused(v: Visitor): Promise<void> {
  await v.openQuiz();
  const tries: [string, () => Promise<Reply>, number[]][] = [
    ["wrong password", () => v.call("POST", "/api/login", { username: "nobody_" + RUN, password: "not-the-password" }), [401]],
    ["short username", () => v.call("POST", "/api/register", { username: "x", password: "long-enough-password" }), [422]],
    ["short password", () => v.call("POST", "/api/register", { username: "valid_" + RUN, password: "short" }), [422]],
    ["malformed body", () => v.call("POST", "/api/register", undefined, "{not json"), [400]],
    ["answer without a session", () => v.call("POST", "/api/quiz/answer", { question: 1, choice: 0 }), [401]],
    ["quiz without a session", () => v.call("GET", "/api/quiz"), [401]],
  ];
  for (const [what, send, want] of tries.filter(() => rnd() < 0.6)) {
    const r = await send();
    if (want.includes(r.status)) totals.refused_as_expected++;
    expect(what, r, want);
    await pause(1.5);
  }
}

// ---- run ----
async function guard(): Promise<void> {
  const host = new URL(TARGET).hostname;
  const local = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  let engine = "unknown";
  try {
    const h = (await (await fetch(TARGET + "/_ia/health", { signal: AbortSignal.timeout(5000) })).json()) as { worker?: { data?: { engine?: string } } };
    engine = h.worker?.data?.engine ?? "unknown";
  } catch {
    /* reported below */
  }
  if (arg.yes) return;
  if (!local) {
    console.error(`${TARGET} is not this machine. Every registration and answer there is a real agent run. Pass --yes if that is what you want.`);
    process.exit(2);
  }
  if (engine !== "mock") {
    console.error(`${TARGET} reports engine "${engine}", not "mock": it would spend model money and create real accounts. Start a mock instance (see the top of this file) or pass --yes.`);
    process.exit(2);
  }
}

const quantile = (v: number[], q: number) => (v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)] : 0);
function report(wallS: number, interrupted = false): void {
  const table = [...routes]
    .map(([route, s]) => ({ route, n: s.n, status: s.status, via: s.via, p50: Math.round(quantile(s.ms, 0.5)), p90: Math.round(quantile(s.ms, 0.9)), p99: Math.round(quantile(s.ms, 0.99)), max: Math.round(Math.max(...s.ms)) }))
    .sort((a, b) => b.n - a.n);
  const out = { target: TARGET, interrupted, wall_s: Math.round(wallS * 10) / 10, ...totals, requests_per_s: Math.round((totals.requests / wallS) * 10) / 10, routes: table };
  if (arg.json) return console.log(JSON.stringify(out, null, 1));
  console.log(`\n${interrupted ? "Interrupted. " : ""}${totals.sessions} sessions, ${totals.requests} requests in ${out.wall_s} s (${out.requests_per_s}/s); ${totals.timeouts} timed out, ${totals.network} network errors`);
  console.log(`accounts: ${totals.registered} created, ${totals.register_refused} refused · logins: ${totals.logins} · answers: ${totals.answers} judged (${totals.correct} correct), ${totals.answer_errors} failed · support tickets answered: ${totals.tickets} · refused as expected: ${totals.refused_as_expected}`);
  console.log(`\n${"route".padEnd(30)} ${"n".padStart(5)}  ${"p50".padStart(6)} ${"p90".padStart(6)} ${"p99".padStart(6)} ${"max".padStart(6)}  status · answered by`);
  for (const r of table) {
    const fmt = (o: Record<string, number>) => Object.entries(o).map(([k, n]) => `${k}×${n}`).join(" ");
    console.log(`${r.route.padEnd(30).slice(0, 30)} ${String(r.n).padStart(5)}  ${String(r.p50).padStart(6)} ${String(r.p90).padStart(6)} ${String(r.p99).padStart(6)} ${String(r.max).padStart(6)}  ${fmt(r.status)}${Object.keys(r.via).length ? " · " + fmt(r.via) : ""}`);
  }
  if (totals.unexpected.length) console.log("\nunexpected answers:\n  " + totals.unexpected.join("\n  "));
}

await guard();
const t0 = performance.now();
process.on("SIGINT", () => {
  report((performance.now() - t0) / 1000, true);
  process.exit(130);
});
const inFlight = new Set<Promise<void>>();
for (let i = 0; i < EVENTS; i++) {
  while (inFlight.size >= CONCURRENCY) await Promise.race(inFlight);
  const v = new Visitor();
  const kind = rnd();
  const run: Promise<void> = (kind < 0.65 ? player(v, i) : kind < 0.9 ? browser(v) : confused(v))
    .catch((e) => void (totals.unexpected.length < 12 && totals.unexpected.push(`session ${i}: ${(e as Error).message}`)))
    .then(() => {
      totals.sessions++;
      inFlight.delete(run);
    });
  inFlight.add(run);
  await sleep((-Math.log(1 - rnd()) / RATE) * 1000); // Poisson arrivals
}
await Promise.all(inFlight);

// The site's own count must agree with what the sessions were told.
const board = await new Visitor().call("GET", "/api/leaderboard");
if (board.status === 200 && Number.isInteger(board.body?.registered)) {
  const line = `leaderboard reports ${board.body.registered} registered account(s); this run created ${totals.registered}`;
  if (board.body.registered < totals.registered) totals.unexpected.push(line);
  else if (!arg.json) console.log("\n" + line + (board.body.registered > totals.registered ? " (the rest were there before)" : ""));
}
report((performance.now() - t0) / 1000);
process.exit(totals.unexpected.length || totals.timeouts || totals.network ? 1 : 0);
