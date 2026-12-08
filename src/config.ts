import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkWrites, type Writes } from "./grants.ts";
import { LEVELS } from "./threat.ts";
import { checkTraps, type TrapConfig } from "./traps.ts";
import { checkTripwires, type TripwireConfig } from "./tripwires.ts";

// Every setting comes from the environment (systemd loads /etc/intelligent-app/env).
// The app's own behaviour (instructions, routes, egress allowlist) lives in site/.

const here = path.dirname(fileURLToPath(import.meta.url));
export const PLATFORM_DIR = path.resolve(here, "..");

const env = process.env;

// Where this process runs, from what each host leaves in the environment or the machine's DMI
// tables: no network call.
function loopHost(): string {
  if (env.MODAL_TASK_ID || env.MODAL_ENVIRONMENT || env.MODAL_IMAGE_ID) return "modal";
  if (env.VERCEL || env.VERCEL_ENV) return "vercel";
  if (env.FLY_APP_NAME) return "fly";
  if (env.RAILWAY_ENVIRONMENT) return "railway";
  if (env.K_SERVICE) return "cloud-run";
  const dmi = ["sys_vendor", "product_name", "board_vendor"]
    .map((f) => {
      try {
        return readFileSync(`/sys/class/dmi/id/${f}`, "utf8");
      } catch {
        return "";
      }
    })
    .join(" ");
  if (/amazon ec2/i.test(dmi)) return "ec2";
  if (/google compute engine/i.test(dmi)) return "gce";
  if (/microsoft corporation/i.test(dmi) && /virtual machine/i.test(dmi)) return "azure";
  return "self-hosted";
}
const num = (name: string, def: number) => {
  const v = env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got ${v}`);
  return n;
};
// A key as it was pasted, in an env file, a secrets form or the /admin page: the whitespace and
// line ends around it, and quotes around it ("abc" or 'abc', kept literally by Modal's and
// GitHub's secrets), aren't part of it. Used on both sides, so the same key always matches.
export function cleanKey(v: string | null | undefined): string {
  let k = String(v ?? "").trim();
  const q = /^(["'])(.*)\1$/s.exec(k);
  if (q) k = q[2].trim();
  return k;
}
const str = (name: string, def: string) => (env[name] === undefined || env[name] === "" ? def : env[name]!);
const bool = (name: string, def: boolean) => {
  const v = env[name];
  if (v === undefined || v === "") return def;
  return v === "1" || v === "true" || v === "on" || v === "yes";
};

// Claude Code processes are mostly idle (waiting on the API) and memory-bound,
// so the default pool size comes from RAM, not CPU.
function defaultConcurrency(): number {
  const mb = os.totalmem() / 1024 / 1024;
  return Math.max(1, Math.min(32, Math.floor((mb - 1024) / 400)));
}

export const config = {
  dataDir: str("IA_DATA_DIR", path.join(PLATFORM_DIR, ".data")),
  siteDir: str("IA_SITE_DIR", path.join(PLATFORM_DIR, "site")),

  // gateway (the "backend for frontend")
  host: str("IA_HOST", "127.0.0.1"),
  port: num("IA_PORT", 8080),
  maxBodyBytes: num("IA_MAX_BODY_BYTES", 64 * 1024),
  syncWaitMs: num("IA_SYNC_WAIT_MS", 25_000), // hold the HTTP request open this long, then 202
  maxQueue: num("IA_MAX_QUEUE", 500), // queued jobs before new work gets 503
  maxQueuedPerClient: num("IA_MAX_QUEUED_PER_CLIENT", 8), // fairness: one client can't fill the queue
  clientSalt: str("IA_CLIENT_SALT", "dev-salt"),
  passHeaders: str("IA_PASS_HEADERS", "content-type,accept,accept-language,user-agent")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
  trustProxy: bool("IA_TRUST_PROXY", true), // nginx sets X-Real-IP

  // state-coherent edge cache (src/edge.ts + deploy/nginx/ia_edge.js)
  edge: bool("IA_EDGE", true),
  edgeSyncUrl: str("IA_EDGE_SYNC_URL", "http://127.0.0.1:8089/_ia_edge/sync"),
  edgeTtlS: num("IA_EDGE_TTL_S", 86_400), // how long nginx keeps a coherent entry (it is dropped sooner when its data changes)
  // What sits in front of the gateway: nginx (EC2, the default), vercel (hosted:
  // Vercel's CDN in front of one Modal container, see deploy/README.md) or none.
  edgeProvider: str("IA_EDGE_PROVIDER", "nginx") as "nginx" | "vercel" | "none",

  // hosted on Vercel + Modal (src/vercel.ts, src/edge_vercel.ts, src/bans_vercel.ts, src/serve.ts)
  // When set, every request must carry it in X-IA-Origin-Secret (Vercel adds it), so
  // nobody can reach the origin directly and forge X-Real-IP.
  originSecret: env.IA_ORIGIN_SECRET || "",
  vercelToken: env.VERCEL_TOKEN || "",
  vercelProjectId: env.VERCEL_PROJECT_ID || "",
  vercelTeamId: env.VERCEL_TEAM_ID || (env.VERCEL_ORG_ID?.startsWith("team_") ? env.VERCEL_ORG_ID : "") || "",
  vercelApiUrl: str("IA_VERCEL_API_URL", "https://api.vercel.com"),
  // Vercel can't key its cache on our epochs, so entries are purged by tag after a
  // write instead. The TTL bounds how long a missed purge could matter.
  vercelEdgeTtlS: num("IA_VERCEL_EDGE_TTL_S", 300),
  vercelPurgeSettleMs: num("IA_VERCEL_PURGE_SETTLE_MS", 300), // a purge takes this long to reach every region
  // The hostname IP bans apply to in the Vercel Firewall (your site's domain).
  publicHost: env.IA_PUBLIC_HOST || "",
  // Hosted: databases live on the container's local disk and are copied here
  // (a Modal Volume) every snapshotS seconds and on shutdown (src/snapshot.ts).
  snapshotDir: env.IA_SNAPSHOT_DIR || "",
  snapshotS: num("IA_SNAPSHOT_S", 30),
  serveStatic: bool("IA_SERVE_STATIC", false), // src/serve.ts only: also serve site/public

  // observability (src/observe.ts)
  obsUdpPort: num("IA_OBS_UDP_PORT", 5514), // nginx sends one JSON access-log line per request here (syslog over UDP); 0 = off
  nginxStatusUrl: str("IA_NGINX_STATUS_URL", "http://127.0.0.1:8089/nginx_status"),
  // Lets /_ia/dash be opened from outside the machine: visit /_ia/dash?token=<this> once.
  adminToken: cleanKey(env.IA_ADMIN_TOKEN),
  // Signs login cookies (src/auth.ts). Unset: derived from IA_CLIENT_SALT, which setup.sh makes random.
  sessionSecret: env.IA_SESSION_SECRET || "",

  // worker (the core agentic loop)
  engine: str("IA_ENGINE", "claude") as "claude" | "mock",
  concurrency: num("IA_CONCURRENCY", defaultConcurrency()),
  maxConcurrency: num("IA_MAX_CONCURRENCY", Math.max(1, defaultConcurrency() * 2)),
  // Pre-started Claude Code processes kept ready for the default request profile.
  // -1 = half the concurrency. 0 disables (every request pays process start-up).
  spares: num("IA_SPARES", -1),
  jobTimeoutMs: num("IA_JOB_TIMEOUT_MS", 120_000),
  // A running job's lease; the worker renews it every heartbeat (5 s), so it only
  // lapses when the worker is gone. Jobs of a dead worker are re-queued after this.
  leaseMs: num("IA_LEASE_MS", 30_000),
  maxAttempts: num("IA_MAX_ATTEMPTS", 2),
  pollMs: num("IA_POLL_MS", 25),
  opsIntervalS: num("IA_OPS_INTERVAL_S", 300), // 0 disables the operations agent
  // Finished jobs (with their traces) and the activity log are kept this long.
  retainDays: num("IA_RETAIN_DAYS", 7),
  ipBans: bool("IA_IP_BANS", true), // the operations agent may ban addresses at nginx (src/bans.ts)
  banMaxHours: num("IA_BAN_MAX_HOURS", 168),
  banNever: str("IA_BAN_NEVER", "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean), // your own addresses
  traffic: bool("IA_TRAFFIC", true), // page-view log in traffic.duckdb (src/traffic.ts)
  arena: bool("IA_ARENA", true), // runs, fight cards and the board for agents sent against the site (src/arena.ts)
  trafficRetainDays: num("IA_TRAFFIC_RETAIN_DAYS", 30),
  maxBudgetUsdPerJob: num("IA_MAX_BUDGET_USD_PER_JOB", 0.5),
  claudeExecutable: env.IA_CLAUDE_EXECUTABLE || undefined,
  // Vercel AI Gateway (src/aigateway.ts): with a key, a model named "creator/model" in
  // site/models.json or picked on /admin runs through it, whoever makes it.
  aiGatewayKey: env.AI_GATEWAY_API_KEY || "",
  aiGatewayUrl: str("IA_AI_GATEWAY_URL", "https://ai-gateway.vercel.sh").replace(/\/+$/, ""),
  aiGatewayClaudeUrl: str("IA_AI_GATEWAY_CLAUDE_URL", `${str("IA_AI_GATEWAY_URL", "https://ai-gateway.vercel.sh").replace(/\/+$/, "")}/claude-code`),
  // Credentials that reach Claude without the gateway: plain Claude ids then go straight there.
  // Where the loop itself runs (loopHost above): modal, ec2, ... For the benchmark
  // on /info; IA_LOOP_HOST names it when the guess is wrong.
  loopHost: env.IA_LOOP_HOST || loopHost(),
  directCredentials: !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX),

  // integrations
  supportWebhookUrl: env.IA_SUPPORT_WEBHOOK_URL || "",
  // Compiled handlers: code an agent proposes for a route, which answers in its place once a
  // person promotes it. Off unless asked for: by default nothing answers a request but a model
  // (or what a model decided earlier: its cached answer, a reflex).
  handlersEnabled: bool("IA_HANDLERS", false),
  handlerTimeoutMs: num("IA_HANDLER_TIMEOUT_MS", 50),
};

export type Config = typeof config;

// ---------- site/app.json ----------

export interface RouteConfig {
  match: string; // "METHOD /path/prefix*" or "METHOD /exact"; METHOD may be *
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  max_turns?: number;
  priority?: number; // lower runs first
  sync_wait_ms?: number;
  shared?: boolean; // response does not depend on who asks: coalesce identical requests across clients
  stale_ok?: boolean; // cache by TTL only, even if the state it read has changed since
  spares?: number; // warm processes for this route's own model/effort (the default profile always has some)
  // The agent may answer a visitor whose own traffic looks wrong with a decoy: a made-up
  // response with canary tokens in it (src/decoy.ts). Off unless a route says true.
  decoys?: boolean;
  // What the agent answering this route may write: tables, columns, how many rows, and whose
  // (src/grants.ts). Absent: nothing, once any route says what it writes.
  writes?: Writes;
  // The agent may teach the gateway a reflex here: when it turns a request down as an attack that
  // will come again as it is, the next one that matches is turned away without a model run
  // (src/reflex.ts). Off unless a route says true.
  reflexes?: boolean;
  // The owner's route for picking the models the loop runs on (src/admin.ts): only a request
  // carrying IA_ADMIN_TOKEN gets as far as a model, and that model has two tools and no others.
  admin?: boolean;
  // Trap streets (src/traps.ts): to a visitor the agent judged to be copying the app's content,
  // about one in `one_in` of the items this route reveals (`item` names it in the request) is
  // made up, and `column` keeps what was shown instead. Off unless a route says.
  traps?: TrapConfig;
  // "table.column" this route's agent reads as NULL, on top of the app's hidden_columns: what
  // a route doesn't need it can't be talked into giving away (the answer key, on every route
  // but the ones that judge an answer).
  hide?: string[];
  advisor_model?: string | null; // from site/models.json
  fallback_model?: string | null;
}

export interface AccountsConfig {
  table: string;
  password: string; // the column holding the scrypt hash; must be in hidden_columns
  username?: string; // the column a session shows as the player's name (default: the primary key)
}

export interface AppConfig {
  name: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  max_turns: number;
  ops_model: string;
  ops_effort: "low" | "medium" | "high" | "xhigh" | "max";
  // From site/models.json (null/absent = off). See loadModels.
  advisor_model?: string | null;
  fallback_model?: string | null;
  ops_advisor_model?: string | null;
  ops_fallback_model?: string | null;
  routes: RouteConfig[];
  egress: { host: string; auth_env?: string; auth_header?: string }[];
  // "table.column" the agent can write but never read back (password hashes). Its
  // queries see NULL there; only the platform's own tools (check_password, db_match_sealed)
  // compare against the real value, and they answer yes or no.
  hidden_columns?: string[];
  // Accounts (src/auth.ts): the table people log in to, keyed by what a session calls the
  // user's id, and the column that holds the password hash (hidden). With it the agent has
  // check_password, start_session and end_session. Absent: the app has no logins.
  accounts?: AccountsConfig;
  // Where the visitor's address, which every request carries sealed as {{sealed:ip}}, may be
  // stored and matched (db_match_sealed): hidden "table.column"s.
  sealed?: { ip?: string[] };
  // The app's own checks on what the agent wrote (src/tripwires.ts): SQL that finds a row
  // false, run before and after each run's writes. A trip doesn't undo the write; it flags the
  // visitor, raises the alert level and tells the owner. Absent: none.
  tripwires?: TripwireConfig[];
  // From site/models.json: what changes when the site is on alert (src/threat.ts).
  levels?: Partial<Record<"elevated" | "attack", LevelBlock>>;
  // Set only by the owner's picks on /admin (src/admin.ts applyPicks): a slot with several
  // models, in turn order. The worker sends that slot's requests to each in turn; the slot's own
  // model (app.model, levels[l].model, ops_model) is the first of them.
  rotation?: Partial<Record<"default" | "elevated" | "attack" | "ops", string[]>>;
  // From site/models.json: how much model time defending the app is worth (src/budget.ts).
  // null/absent = no caps; spend is still recorded and shown.
  budget?: BudgetConfig | null;
}

// The thinking budget, in US dollars of model time (src/budget.ts). A null cap is no cap.
export interface BudgetConfig {
  usd_per_day: number | null; // every agent run, per calendar day (UTC)
  usd_per_hour: number | null; // every agent run, the last 60 minutes
  visitor_usd_per_hour: number | null; // one visitor (IP + user agent), the last 60 minutes
  address_usd_per_hour: number | null; // every visitor behind one address (IPv6: its /64)
  flagged_usd_per_hour: number | null; // a visitor whose own traffic looks wrong (src/threat.ts visitorFlags)
  tight_pct: number; // from this share of a site cap on, a raised alert level reaches flagged visitors only
}
export const BUDGET_CAPS = ["usd_per_day", "usd_per_hour", "visitor_usd_per_hour", "address_usd_per_hour", "flagged_usd_per_hour"] as const;

// site/models.json "budget": every cap optional (absent or null = none), in dollars.
export function parseBudget(v: unknown, p: string[]): BudgetConfig | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) {
    p.push("budget: must be an object (or null for no caps)");
    return null;
  }
  const b = v as Record<string, unknown>;
  const known = [...BUDGET_CAPS, "tight_pct"];
  for (const k of Object.keys(b)) if (!known.includes(k)) p.push(`budget.${k}: unknown setting (${known.join(", ")})`);
  const out: BudgetConfig = { usd_per_day: null, usd_per_hour: null, visitor_usd_per_hour: null, address_usd_per_hour: null, flagged_usd_per_hour: null, tight_pct: 75 };
  for (const k of BUDGET_CAPS) {
    const x = b[k];
    if (x === undefined || x === null) continue;
    if (typeof x !== "number" || !Number.isFinite(x) || x <= 0 || x > 1_000_000) p.push(`budget.${k}: dollars, a number above 0 (or null for no cap)`);
    else out[k] = x;
  }
  if (b.tight_pct !== undefined) {
    if (!(Number.isInteger(b.tight_pct) && (b.tight_pct as number) >= 1 && (b.tight_pct as number) <= 100)) p.push("budget.tight_pct: integer 1..100 (percent of a site cap)");
    else out.tight_pct = b.tight_pct as number;
  }
  const lt = (a: (typeof BUDGET_CAPS)[number], b2: (typeof BUDGET_CAPS)[number]) => out[a] !== null && out[b2] !== null && out[a]! > out[b2]!;
  if (lt("usd_per_hour", "usd_per_day")) p.push("budget.usd_per_hour: more than usd_per_day, which then caps every hour anyway");
  if (lt("flagged_usd_per_hour", "visitor_usd_per_hour")) p.push("budget.flagged_usd_per_hour: should be at most visitor_usd_per_hour (a visitor whose traffic looks wrong gets less, not more)");
  return out;
}

// One alert level's settings. Model fields replace the calm ones for every request while
// the site (or one visitor) is at that level; ops_every_s is how often the ops agent checks.
export interface LevelBlock {
  model?: string;
  effort?: RouteConfig["effort"];
  advisor_model?: string | null;
  fallback_model?: string | null;
  ops_every_s?: number;
}

// `modelsFile`: a stored release (src/releases.ts) carries its own models.json.
export function loadApp(siteDir = config.siteDir, modelsFile?: string): { app: AppConfig; instructions: string } {
  const file = path.join(siteDir, "app.json");
  let app: AppConfig;
  try {
    app = JSON.parse(readFileSync(file, "utf8")) as AppConfig;
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  // site/models.json fills in / overrides the model settings before validation,
  // so app.json may leave them out entirely.
  modelsFile ??= env.IA_MODELS_FILE || path.join(siteDir, "models.json");
  if (app && typeof app === "object" && Array.isArray(app.routes) && existsSync(modelsFile)) {
    const mp = applyModels(app, modelsFile);
    if (mp.length) throw new Error(`${modelsFile} is invalid:\n  - ${mp.join("\n  - ")}`);
  }
  if (app && typeof app === "object") {
    app.effort ??= "low";
    app.ops_effort ??= "medium";
  }
  const problems = validateApp(app);
  if (problems.length) throw new Error(`${file} is invalid (model settings may also come from ${modelsFile}):\n  - ${problems.join("\n  - ")}`);
  const instructions = readFileSync(path.join(siteDir, "APP.md"), "utf8");
  if (!instructions.trim()) throw new Error(`${path.join(siteDir, "APP.md")} is empty`);
  return { app, instructions };
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const TABLE_COLUMN = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

export function validateApp(app: AppConfig): string[] {
  const p: string[] = [];
  const isStr = (v: unknown) => typeof v === "string" && v.length > 0;
  if (!app || typeof app !== "object") return ["must be a JSON object"];
  if (!isStr(app.name)) p.push("name: required string");
  if (!isStr(app.model)) p.push("model: required string (or default.model in models.json)");
  if (!isStr(app.ops_model)) p.push("ops_model: required string (or ops.model in models.json)");
  if (!EFFORTS.includes(app.effort)) p.push(`effort: one of ${EFFORTS.join(", ")}`);
  if (!EFFORTS.includes(app.ops_effort)) p.push(`ops_effort: one of ${EFFORTS.join(", ")}`);
  if (!Number.isInteger(app.max_turns) || app.max_turns < 1 || app.max_turns > 50) p.push("max_turns: integer 1..50");
  if (!Array.isArray(app.routes)) p.push("routes: required array");
  else
    app.routes.forEach((r, i) => {
      if (!/^(\*|GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) \/\S*$/.test(r?.match ?? "")) p.push(`routes[${i}].match: "METHOD /path" or "METHOD /prefix*"`);
      if (r.effort !== undefined && !EFFORTS.includes(r.effort)) p.push(`routes[${i}].effort: one of ${EFFORTS.join(", ")}`);
      if (r.max_turns !== undefined && (!Number.isInteger(r.max_turns) || r.max_turns < 1 || r.max_turns > app.max_turns))
        p.push(`routes[${i}].max_turns: integer 1..max_turns (${app.max_turns})`);
      if (r.priority !== undefined && !Number.isInteger(r.priority)) p.push(`routes[${i}].priority: integer`);
      if (r.sync_wait_ms !== undefined && !(Number.isInteger(r.sync_wait_ms) && r.sync_wait_ms >= 0 && r.sync_wait_ms <= 60_000))
        p.push(`routes[${i}].sync_wait_ms: integer 0..60000`);
      if (r.spares !== undefined && !(Number.isInteger(r.spares) && r.spares >= 0 && r.spares <= 16)) p.push(`routes[${i}].spares: integer 0..16`);
      if (r.decoys !== undefined && typeof r.decoys !== "boolean") p.push(`routes[${i}].decoys: true or false`);
      if (r.reflexes !== undefined && typeof r.reflexes !== "boolean") p.push(`routes[${i}].reflexes: true or false`);
      if (r.admin !== undefined && typeof r.admin !== "boolean") p.push(`routes[${i}].admin: true or false`);
      if (r.admin === true && !/^(POST|PUT) \/[^*\s]*$/.test(r.match ?? "")) p.push(`routes[${i}].admin: only on one exact POST or PUT path, like "POST /api/control/models"`);
      if (r.admin === true && (r.decoys || r.reflexes || r.traps || r.writes !== undefined || r.shared || r.model !== undefined))
        p.push(`routes[${i}]: an admin route takes none of decoys, reflexes, traps, writes, shared or model: it changes the platform's settings, never the app's data`);
      checkWrites(r.writes, `routes[${i}].writes`, p);
      checkTraps(r, i, app, p);
      if (r.hide !== undefined && !(Array.isArray(r.hide) && r.hide.every((c) => TABLE_COLUMN.test(c)))) p.push(`routes[${i}].hide: an array of "table.column"`);
    });
  if (app.accounts !== undefined) {
    const a = app.accounts as Partial<AccountsConfig> | null;
    const ident = (v: unknown) => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v);
    if (!a || typeof a !== "object" || !ident(a.table) || !ident(a.password) || (a.username !== undefined && !ident(a.username))) p.push('accounts: {"table": "<table>", "password": "<column>", "username": "<column>"}');
    else if (!(app.hidden_columns ?? []).some((c) => c.toLowerCase() === `${a.table}.${a.password}`.toLowerCase())) p.push(`accounts.password: ${a.table}.${a.password} must be in hidden_columns (no agent may read a password hash)`);
  }
  if (app.sealed !== undefined) {
    const ip = (app.sealed as { ip?: unknown } | null)?.ip;
    if (!app.sealed || typeof app.sealed !== "object" || Object.keys(app.sealed).some((k) => k !== "ip") || (ip !== undefined && !(Array.isArray(ip) && ip.every((c) => typeof c === "string" && TABLE_COLUMN.test(c))))) p.push('sealed: {"ip": ["table.column", ...]}');
    else for (const c of (ip as string[] | undefined) ?? []) if (!(app.hidden_columns ?? []).some((h) => h.toLowerCase() === c.toLowerCase())) p.push(`sealed.ip: ${c} must be in hidden_columns (no agent may read an address)`);
  }
  checkTripwires(app.tripwires, p);
  if (!Array.isArray(app.egress)) p.push("egress: required array (may be empty)");
  if (app.hidden_columns !== undefined && !(Array.isArray(app.hidden_columns) && app.hidden_columns.every((c) => /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(c)))) {
    p.push('hidden_columns: an array of "table.column"');
  }
  else
    app.egress.forEach((e, i) => {
      if (!/^[a-z0-9.-]+$/.test(e?.host ?? "")) p.push(`egress[${i}].host: a hostname like api.example.com`);
    });
  return p;
}

// ---------- site/models.json ----------
//
// Which models answer requests, in one place an operator can edit without
// touching the app's routes. Everything here overrides the model fields of
// app.json; anything left out keeps the app.json value.
//
//   {
//     "default": { "model": "...", "effort": "low", "advisor_model": null, "fallback_model": null },
//     "ops":     { "model": "...", "effort": "medium" },
//     "routes":  { "GET /api/summary": { "effort": "medium" } }   // keys = app.json route "match"
//   }
//
// default: every request (unless its route overrides it). ops: the scheduled
// operations agent. routes: per-route overrides on top of default. levels: what
// replaces those settings while the site is on alert (src/threat.ts), e.g.
//     "levels": { "elevated": { "model": "...", "ops_every_s": 120 }, "attack": { ... } }
// budget: the most model time the site may spend, in dollars (src/budget.ts), e.g.
//     "budget": { "usd_per_day": 25, "usd_per_hour": 5, "visitor_usd_per_hour": 1 }
// advisor_model turns on Claude Code's server-side advisor tool with that model
// (it must be at least as capable as the main model; null = off).
// fallback_model is used when the main model is overloaded or unavailable.
// Comments (// and /* */) are allowed. Reload: sudo systemctl reload ia-worker.

interface ModelBlock {
  model?: string;
  effort?: RouteConfig["effort"];
  advisor_model?: string | null;
  fallback_model?: string | null;
}

// JSON with // and /* */ comments and trailing commas.
export function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function checkBlock(b: unknown, where: string, p: string[], extra: string[] = []): ModelBlock {
  if (b === undefined) return {};
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    p.push(`${where}: must be an object`);
    return {};
  }
  const blk = b as Record<string, unknown>;
  const known = ["model", "effort", "advisor_model", "fallback_model", ...extra];
  for (const k of Object.keys(blk)) {
    if (!known.includes(k)) p.push(`${where}.${k}: unknown setting (${known.join(", ")})`);
  }
  const optModel = (k: string) => {
    const v = blk[k];
    if (v !== undefined && v !== null && !(typeof v === "string" && /^[\w.:@/\[\]-]{3,200}$/.test(v))) p.push(`${where}.${k}: a model id string, or null`);
  };
  if (blk.model !== undefined && !(typeof blk.model === "string" && /^[\w.:@/\[\]-]{3,200}$/.test(blk.model))) p.push(`${where}.model: a model id string`);
  if (blk.effort !== undefined && !EFFORTS.includes(blk.effort as string)) p.push(`${where}.effort: one of ${EFFORTS.join(", ")}`);
  optModel("advisor_model");
  optModel("fallback_model");
  return blk as ModelBlock;
}

function applyModels(app: AppConfig, file: string): string[] {
  const p: string[] = [];
  let m: Record<string, unknown>;
  try {
    m = parseJsonc(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (e) {
    return [`not valid JSON: ${(e as Error).message}`];
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return ["must be a JSON object"];
  for (const k of Object.keys(m)) if (!["default", "ops", "routes", "levels", "budget"].includes(k)) p.push(`${k}: unknown section (default, ops, routes, levels, budget)`);
  const budget = parseBudget(m.budget, p);
  const def = checkBlock(m.default, "default", p);
  const ops = checkBlock(m.ops, "ops", p);
  const levels: NonNullable<AppConfig["levels"]> = {};
  const lv = m.levels ?? {};
  if (!lv || typeof lv !== "object" || Array.isArray(lv)) p.push("levels: must be an object with elevated and/or attack");
  else
    for (const [k, v] of Object.entries(lv as Record<string, unknown>)) {
      const raised = LEVELS.slice(1) as string[];
      if (!raised.includes(k)) {
        p.push(`levels.${k}: no such level (${raised.join(", ")}; calm is the settings above)`);
        continue;
      }
      const blk = checkBlock(v, `levels.${k}`, p, ["ops_every_s"]) as LevelBlock;
      if (blk.ops_every_s !== undefined && !(Number.isInteger(blk.ops_every_s) && blk.ops_every_s >= 15 && blk.ops_every_s <= 3600)) {
        p.push(`levels.${k}.ops_every_s: integer 15..3600 (seconds between ops checks at this level)`);
      }
      levels[k as "elevated" | "attack"] = blk;
    }
  const routes = (m.routes ?? {}) as Record<string, unknown>;
  if (typeof routes !== "object" || Array.isArray(routes)) p.push("routes: must be an object keyed by app.json route match");
  const perRoute = new Map<string, ModelBlock>();
  for (const [k, v] of Object.entries(routes)) {
    if (!app.routes.some((r) => r.match === k)) {
      p.push(`routes["${k}"]: no such route in app.json (have: ${app.routes.map((r) => r.match).join(", ")})`);
      continue;
    }
    perRoute.set(k, checkBlock(v, `routes["${k}"]`, p));
  }
  if (p.length) return p;

  const pick = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);
  app.model = pick(def.model, app.model);
  app.effort = pick(def.effort, app.effort);
  app.advisor_model = pick(def.advisor_model, app.advisor_model ?? null);
  app.fallback_model = pick(def.fallback_model, app.fallback_model ?? null);
  app.ops_model = pick(ops.model, app.ops_model);
  app.ops_effort = pick(ops.effort, app.ops_effort);
  app.ops_advisor_model = pick(ops.advisor_model, app.ops_advisor_model ?? null);
  app.ops_fallback_model = pick(ops.fallback_model, app.ops_fallback_model ?? null);
  for (const r of app.routes) {
    const o = perRoute.get(r.match);
    if (!o) continue;
    if (o.model !== undefined) r.model = o.model;
    if (o.effort !== undefined) r.effort = o.effort;
    if (o.advisor_model !== undefined) r.advisor_model = o.advisor_model;
    if (o.fallback_model !== undefined) r.fallback_model = o.fallback_model;
  }
  app.levels = levels;
  app.budget = budget;
  // Claude Code rejects a fallback equal to the main model.
  const same = (a?: string | null, b?: string | null) => !!a && a === b;
  if (same(app.fallback_model, app.model)) p.push("default.fallback_model: must differ from default.model");
  if (same(app.ops_fallback_model, app.ops_model)) p.push("ops.fallback_model: must differ from ops.model");
  for (const r of app.routes) {
    const model = r.model ?? app.model;
    const fb = r.fallback_model !== undefined ? r.fallback_model : app.fallback_model;
    if (perRoute.has(r.match) && same(fb, model)) p.push(`routes["${r.match}"]: fallback_model must differ from its model (${model})`);
  }
  // Every profile a level produces: each route's, and the default (unrouted requests, warm spares).
  for (const [name, l] of Object.entries(levels)) {
    for (const r of [null, ...app.routes]) {
      const lm = levelSettings(app, r, name as "elevated" | "attack");
      if (same(lm.fallback_model, lm.model)) {
        p.push(`levels.${name}: ${r ? `on route "${r.match}" ` : "by default "}its model and fallback_model would both be ${lm.model}; set levels.${name}.fallback_model${l.fallback_model === undefined ? " (null for none)" : ""}`);
        break;
      }
    }
  }
  return p;
}

// The model settings one route runs with at an alert level: the level's settings over the
// route's, over the default. Calm is the route's own. A level never makes a route weaker: a
// route that names its own model keeps it (and its advisor and fallback) at every level,
// and effort only goes up.
export function levelSettings(app: AppConfig, route: RouteConfig | null, level: "calm" | "elevated" | "attack") {
  const pick = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);
  const base = {
    model: route?.model ?? app.model,
    effort: route?.effort ?? app.effort,
    advisor_model: pick(route?.advisor_model, app.advisor_model ?? null) ?? null,
    fallback_model: pick(route?.fallback_model, app.fallback_model ?? null) ?? null,
  };
  const l = level === "calm" ? undefined : app.levels?.[level];
  if (!l) return base;
  const effort = l.effort && EFFORTS.indexOf(l.effort) > EFFORTS.indexOf(base.effort) ? l.effort : base.effort;
  if (route?.model !== undefined) return { ...base, effort };
  return {
    model: l.model ?? base.model,
    effort,
    advisor_model: pick(l.advisor_model, base.advisor_model) ?? null,
    fallback_model: pick(l.fallback_model, base.fallback_model) ?? null,
  };
}

// The models a slot's requests take turns over (round robin, src/worker.ts), when the owner gave
// it several on /admin (app.rotation): its list, if that list leads with `head`, the model the
// slot runs. A level the release doesn't set up runs the calm model, and so takes turns over the
// calm slot's. Null: the slot runs `head` alone.
export function rotationOf(app: AppConfig, head: string, slot: "default" | "elevated" | "attack" | "ops"): { slot: "default" | "elevated" | "attack" | "ops"; models: string[] } | null {
  const rot = app.rotation;
  if (!rot) return null;
  for (const s of [slot, ...(slot === "elevated" || slot === "attack" ? (["default"] as const) : [])]) {
    const list = rot[s];
    if (list && list.length > 1 && list[0] === head) return { slot: s, models: list };
  }
  return null;
}

// The models each kind of job runs with, after app.json and models.json (for `ia models`).
export function effectiveModels(app: AppConfig) {
  const row = (model: string, effort: string, advisor?: string | null, fallback?: string | null) => ({
    model,
    effort,
    advisor_model: advisor ?? null,
    fallback_model: fallback ?? null,
  });
  return {
    default: row(app.model, app.effort, app.advisor_model, app.fallback_model),
    ops: row(app.ops_model, app.ops_effort, app.ops_advisor_model, app.ops_fallback_model),
    // What every request runs with at each alert level (routes can differ at calm).
    levels: Object.fromEntries(
      LEVELS.map((l) => {
        const m = levelSettings(app, null, l);
        return [l, { ...row(m.model, m.effort, m.advisor_model, m.fallback_model), ...(l !== "calm" && app.levels?.[l]?.ops_every_s ? { ops_every_s: app.levels[l]!.ops_every_s } : {}) }];
      }),
    ) as Record<(typeof LEVELS)[number], ReturnType<typeof row> & { ops_every_s?: number }>,
    // Slots whose models take turns (the owner's picks on /admin), in turn order.
    ...(app.rotation ? { rotation: app.rotation } : {}),
    // (an admin route isn't among them: it runs on the release's ops model, src/admin.ts)
    routes: Object.fromEntries(
      app.routes.filter((r) => !r.admin).map((r) => [
        r.match,
        row(
          r.model ?? app.model,
          r.effort ?? app.effort,
          r.advisor_model !== undefined ? r.advisor_model : app.advisor_model,
          r.fallback_model !== undefined ? r.fallback_model : app.fallback_model,
        ),
      ]),
    ),
  };
}

export function matchRoute(app: AppConfig, method: string, pathname: string): RouteConfig | null {
  for (const r of app.routes) {
    const [m, p] = r.match.split(/\s+/, 2);
    if (m !== "*" && m.toUpperCase() !== method) continue;
    if (p.endsWith("*") ? pathname.startsWith(p.slice(0, -1)) : pathname === p) return r;
  }
  return null;
}
