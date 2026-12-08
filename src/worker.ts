import { createHash, randomBytes } from "node:crypto";
import { adminContext, type AdminRun, applyPicks, modelChoices, picksVersion, type Picks, type ProbeResult, probeProfile, readPicks, slotViews, writePicks } from "./admin.ts";
import { type Catalog, sharedCatalog } from "./aigateway.ts";
import { hashPassword, openSecret, type SealedMap, sessionSecretOf } from "./auth.ts";
import { expireBans } from "./bans.ts";
import { budgetForOps, estimateUsd, readBudget, recordSpend } from "./budget.ts";
import { cacheKey, cachePut } from "./cache.ts";
import { type AppConfig, type Config, config, effectiveModels, levelSettings, loadApp, matchRoute, type RouteConfig } from "./config.ts";
import { type DB, event, getKnobs, heartbeat, knobDefaults, type Knobs, noteEdgeRoute, openDb } from "./db.ts";
import { decoysOn, finishDecoy, wantsDecoy } from "./decoy.ts";
import { decideHandUp, type DuressRun, duressForOps, duressOn, handUpBlock, handUpGate, noteHandedUp, parsePrior, type Prior, verdictOf } from "./duress.ts";
import { ClaudeEngine, EngineError } from "./engine/claude.ts";
import { MockEngine } from "./engine/mock.ts";
import type { Engine, Profile } from "./engine/types.ts";
import { grantProblems, guardFor, mayWrite, recordRefusals, writesFor } from "./grants.ts";
import { log } from "./log.ts";
import { metrics } from "./metrics.ts";
import { adminSystemPrompt, adminUserMessage, httpSystemPrompt, httpUserMessage, RESPONSE_SCHEMA, OPS_SCHEMA, opsSystemPrompt, opsUserMessage, responseSchema } from "./prompt.ts";
import { claim, complete, enqueue, errorResponse, fail, handUpJob, prune, recoverExpired, recoverOrphans, renewLeases, requeue, setLoopHost } from "./queue.ts";
import { liveRelease, loadRelease, noteDisk, readRelease, releasesForOps, sweepDirs } from "./releases.ts";
import { learnReflex, type ReflexRun, reflexesForOps, reflexesOn, reflexRoute } from "./reflex.ts";
import { AppStore, type Txn } from "./store.ts";
import { type AuthRun, fileEscalation, fillRows, type ToolContext, toolsFor } from "./tools.ts";
import { type Assessment, calmAssessment, isLevel, type Level, opsDue, opsEvery, rank, readAssessment } from "./threat.ts";
import { Trace } from "./trace.ts";
import { finishTrap, itemOf, markCopier, recordTraps, type TrapRun, trapProblems, trapRoute, trapsOn } from "./traps.ts";
import { type CheckResult, recordTrips, tripEscalation, type TripRun, type TripwireConfig, runnableTripwires } from "./tripwires.ts";
import { TrafficStore } from "./traffic.ts";
import type { HttpResponse, JobRow, NormalizedRequest, RunStats } from "./types.ts";

// The core agentic loop. Claims jobs from the queue in priority order, runs each
// one through the engine with up to `concurrency` in flight, commits state,
// fills the response cache, and runs a periodic operations check whose job is
// goal 1: keep the site up.

const MAX_RESPONSE_BYTES = 1024 * 1024;
const ALLOWED_HEADER = /^(x-[a-z0-9-]+|location|set-cookie|content-language|link|vary)$/i;

export function sanitizeResponse(out: unknown): HttpResponse {
  const r = out as Partial<HttpResponse> | null;
  if (!r || !Number.isInteger(r.status) || r.status! < 100 || r.status! > 599 || typeof r.body !== "string") {
    throw new EngineError("agent returned an invalid response", false);
  }
  if (Buffer.byteLength(r.body!) > MAX_RESPONSE_BYTES) throw new EngineError("agent response body over 1 MB", false);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.headers ?? {})) {
    if (!ALLOWED_HEADER.test(k) || typeof v !== "string" || /[\r\n]/.test(v)) continue;
    // The session cookie is the platform's to set (start_session, end_session): never the agent's own.
    if (/^set-cookie$/i.test(k) && /^\s*ia_(session|admin)\s*=/i.test(v)) continue;
    headers[k.toLowerCase()] = v;
  }
  return {
    status: r.status!,
    content_type: typeof r.content_type === "string" && !/[\r\n]/.test(r.content_type) ? r.content_type : "text/plain; charset=utf-8",
    body: r.body,
    headers,
    cache: r.cache === "public" || r.cache === "private" ? r.cache : "none",
    cache_ttl_s: Math.max(0, Math.min(86_400, Math.floor(r.cache_ttl_s ?? 0))),
  };
}

// One slot's turn on one route (Worker.nextInTurn): how many requests each model was given, and
// where the turn goes on from.
export interface Turn {
  given: Map<string, number>;
  next: number;
}

// The next model of `models` for this turn: the one given the fewest so far, the first of those
// from where the turn left off. Every model gets one before any gets a second, in list order from
// a random start. `rand` for tests.
export function takeTurn(turns: Map<string, Turn>, key: string, models: string[], rand: () => number = Math.random): string {
  let t = turns.get(key);
  if (!t) turns.set(key, (t = { given: new Map(), next: Math.floor(rand() * models.length) % models.length }));
  let best = -1;
  for (let k = 0; k < models.length; k++) {
    const i = (t.next + k) % models.length;
    if (best < 0 || (t.given.get(models[i]) ?? 0) < (t.given.get(models[best]) ?? 0)) best = i;
  }
  const m = models[best];
  t.given.set(m, (t.given.get(m) ?? 0) + 1);
  t.next = (best + 1) % models.length;
  return m;
}

export class Worker {
  readonly id = `worker-${process.pid}-${randomBytes(3).toString("hex")}`;
  private db: DB;
  private store: AppStore;
  private cfg: Config;
  private engine: Engine;
  private app!: AppConfig; // what runs: the release's settings with the owner's model picks on top (src/admin.ts)
  private base!: AppConfig; // the release's own settings (site/models.json)
  private picks: { version: number; picks: Picks } = { version: -1, picks: {} };
  catalog: Catalog; // the Vercel AI Gateway's models (src/aigateway.ts)
  private instructions!: string;
  private profiles = new Map<string, Profile>();
  private running = new Map<string, { job: JobRow; abort: AbortController; done: Promise<void> }>();
  private stopping = false;
  private wake: (() => void) | null = null;
  private timers: NodeJS.Timeout[] = [];
  private loopDone: Promise<void> | null = null;
  private stats = { started: Date.now(), completed: 0, failed: 0, requeued: 0, handed_up: 0, auth_failed_at: 0, billing_failed_at: 0 };
  private spared = new Map<string, Profile>(); // profiles that have warm spares now
  private turn = new Map<string, Turn>(); // fair round robin over a slot's models (rotation), one per slot and route
  private alertCache: { at: number; v: Assessment } = { at: 0, v: calmAssessment(0) };
  private ops = { lastAt: Date.now(), lastLevel: "calm" as Level }; // the last scheduled ops check
  // Releases (src/releases.ts): the one on disk, the one this process runs, and one that
  // wouldn't load (not tried again until the live release changes).
  private diskRelease = "";
  serving = "";
  private unloadable: { id: string; at: number } | null = null; // tried again a minute later, or when the live one changes
  // The page-view log (traffic.duckdb). This process is its only writer; null = off or failed to open.
  traffic: TrafficStore | null = null;
  private checkErrors = new Map<string, number>(); // tripwire id -> when its failure was last logged
  private checks: TripwireConfig[] = []; // the app's tripwires that can run on this schema (src/tripwires.ts)

  constructor(db: DB, store: AppStore, cfg: Config, engine: Engine) {
    this.db = db;
    this.store = store;
    this.cfg = cfg;
    this.engine = engine;
    setLoopHost(cfg.loopHost);
    this.catalog = sharedCatalog(cfg);
    this.noteDisk();
    this.loadConfig();
  }

  // Re-read site/APP.md, app.json, models.json and apply new migrations (SIGHUP).
  async reload(): Promise<void> {
    loadApp(this.cfg.siteDir); // validate before touching anything
    const applied = await this.store.migrate(this.db);
    if (applied.length) event(this.db, "info", "store.migrated", { migrations: applied });
    this.noteDisk();
    this.unloadable = null;
    this.loadConfig();
  }

  // What is on disk, recorded as a release: a deploy, when it is new (src/releases.ts). It was
  // validated first, so a deploy that doesn't load never becomes the live release.
  private noteDisk(): void {
    loadApp(this.cfg.siteDir);
    const r = readRelease(this.cfg.siteDir);
    this.diskRelease = r.id;
    noteDisk(this.db, r);
  }

  // The live release changed (a rollback, or a deploy the gateway noticed first): load it.
  follow(): void {
    try {
      const live = liveRelease(this.db)?.release ?? this.diskRelease;
      const u = this.unloadable;
      if (live !== this.serving && (!u || u.id !== live || Date.now() - u.at > 60_000)) this.loadConfig();
      // The owner picked other models (src/admin.ts, or `ia models reset` from another process).
      else if (picksVersion(this.db) !== this.picks.version) this.repick();
    } catch (e) {
      log.error("release.follow_failed", { error: (e as Error).message });
    }
  }

  // Load the live release: the site directory when it is the one on disk, else its stored copy.
  // One that won't load leaves the current settings in place (at start, the release on disk).
  private loadConfig(): void {
    const want = liveRelease(this.db)?.release ?? this.diskRelease;
    let loaded: { app: AppConfig; instructions: string };
    let release = want;
    try {
      loaded = loadRelease(this.db, this.cfg, want);
      this.unloadable = null;
    } catch (e) {
      this.unloadable = { id: want, at: Date.now() };
      log.error("release.load_failed", { release: want, error: (e as Error).message });
      try {
        event(this.db, "error", "release.load_failed", { release: want, by: "worker", error: (e as Error).message.slice(0, 300) });
      } catch {}
      if (this.serving) return;
      loaded = loadApp(this.cfg.siteDir);
      release = this.diskRelease;
    }
    const { app, instructions } = loaded;
    if (this.serving && release !== this.serving) log.warn("release.serving", { release, was: this.serving, by: "worker" });
    this.serving = release;
    this.store.setHidden(app.hidden_columns);
    // A grant that names a table or column the schema doesn't have refuses every write it was meant for.
    for (const problem of grantProblems(app, (t) => this.store.tableInfo(t))) log.error("grants.problem", { problem });
    // A trap column the schema doesn't have can't keep what a copier was shown (src/traps.ts).
    for (const problem of trapProblems(app, (t) => this.store.tableInfo(t))) log.error("traps.problem", { problem });
    // A tripwire whose table or SQL doesn't fit the schema, or would write, can't run: it is
    // left out of every commit, and said so.
    const tw = runnableTripwires(app, (t) => !!this.store.tableInfo(t), (sql) => this.store.compileCheck(sql));
    for (const problem of tw.problems) log.error("tripwire.problem", { problem });
    this.checks = tw.checks;
    this.base = app;
    this.instructions = instructions;
    this.repick();
    log.info("worker.app_loaded", { app: app.name, routes: app.routes.length, models: effectiveModels(this.app) });
  }

  // The settings that run: the release's, with the owner's model picks on top (src/admin.ts).
  // Called when either changes. Spares were started on the old ones; let them go.
  private repick(): void {
    const stored = readPicks(this.db);
    for (const p of this.profiles.values()) this.engine.setSpares(p, 0);
    this.picks = stored;
    this.app = applyPicks(this.base, stored.picks);
    this.profiles.clear();
    this.spared.clear();
    this.turn.clear();
    for (const s of slotViews(this.base, stored.picks, this.cfg)) if (s.problem) log.error("models.unreachable", { slot: s.slot, model: s.model, problem: s.problem });
  }

  // The models a job of this kind could run on, in turn order: one, unless the owner gave its
  // slot several on /admin (app.rotation). A route that names its own model keeps it. A level
  // the release doesn't set up runs the calm model, and so takes turns over the calm slot's.
  rotationFor(kind: "http" | "ops" | "admin", route: RouteConfig | null, level: Level = "calm"): { slot: string; models: string[] } | null {
    if (kind === "admin") return null;
    const rot = this.app.rotation;
    if (!rot) return null;
    const head = kind === "ops" ? this.app.ops_model : levelSettings(this.app, route, level).model;
    const slot = kind === "ops" ? "ops" : level === "calm" ? "default" : level;
    for (const s of [slot, ...(slot === "elevated" || slot === "attack" ? ["default"] : [])] as const) {
      const list = rot[s as keyof typeof rot];
      if (list && list.length > 1 && list[0] === head) return { slot: s, models: list };
    }
    return null;
  }

  // Whose turn it is in a slot that takes turns: the next model in its list, or undefined (the
  // slot's one model). Called once per job that runs. Fair, which a single turn per slot wasn't:
  //   - each route keeps its own turn, so every model gets its share of every route. One turn for
  //     the whole slot lines up with traffic that comes in a cycle (the quiz: a question, its
  //     answer, the board), and then one model reads every question and another every answer;
  //   - the model given the fewest of this route's requests goes next, so the counts stay level
  //     whatever else happens (a request run on a model asked for doesn't take a turn);
  //   - the turn starts at a random place in the list, so a restart or a change of models doesn't
  //     hand the first model one more each time.
  private nextInTurn(kind: "http" | "ops", route: RouteConfig | null, level: Level = "calm"): string | undefined {
    const r = this.rotationFor(kind, route, level);
    if (!r) return undefined;
    return takeTurn(this.turn, `${r.slot} ${kind === "ops" ? "ops" : (route?.match ?? "*")}`, r.models);
  }

  // How many requests each model of a slot that takes turns has been given since the models
  // last changed, by slot and route (tests).
  turns(): Record<string, Record<string, number>> {
    return Object.fromEntries([...this.turn].map(([k, t]) => [k, Object.fromEntries(t.given)]));
  }

  // The settings a job runs with. A request's alert level (src/threat.ts) swaps in that
  // level's models from site/models.json; the ops agent keeps its own. `model`: one of the
  // slot's models taking turns (rotationFor), in place of its first.
  profileFor(kind: "http" | "ops" | "admin", route: RouteConfig | null, level: Level = "calm", model?: string): Profile {
    const chosen =
      kind === "admin"
        ? // The owner's request to change the models runs on the release's own ops model, never on
          // a pick: a pick that turned out not to work can still be replaced (src/admin.ts).
          { model: this.base.ops_model, effort: this.base.ops_effort, advisor_model: null, fallback_model: this.base.ops_fallback_model ?? null }
        : kind === "ops"
        ? { model: this.app.ops_model, effort: this.app.ops_effort, advisor_model: this.app.ops_advisor_model ?? null, fallback_model: this.app.ops_fallback_model ?? null }
        : levelSettings(this.app, route, level);
    const m = model && model !== chosen.model ? { ...chosen, model, fallback_model: chosen.fallback_model === model ? null : chosen.fallback_model } : chosen;
    const { effort } = m;
    model = m.model;
    const advisorModel = m.advisor_model;
    const fallbackModel = m.fallback_model;
    // Process-level turn cap is app-wide; a route's lower max_turns is enforced
    // per run, so routes that differ only in turn limits share warm processes.
    const maxTurns = kind === "ops" ? 12 : kind === "admin" ? 10 : this.app.max_turns;
    const systemPrompt = kind === "admin" ? adminSystemPrompt(this.app) : kind === "ops" ? opsSystemPrompt(this.app, this.store.schema()) : httpSystemPrompt(this.app, this.instructions, this.store.schema());
    const hash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 8);
    const key = `${kind}:${model}:${effort}:${advisorModel ?? "-"}:${fallbackModel ?? "-"}:${maxTurns}:${hash}`;
    let p = this.profiles.get(key);
    if (!p) {
      p = {
        key,
        kind,
        model,
        effort,
        advisorModel,
        fallbackModel,
        maxTurns,
        systemPrompt,
        tools: toolsFor(kind, this.cfg, this.app),
        schema: kind === "ops" ? (OPS_SCHEMA as unknown as Record<string, unknown>) : kind === "admin" ? (RESPONSE_SCHEMA as unknown as Record<string, unknown>) : responseSchema(decoysOn(this.app), trapsOn(this.app), duressOn(this.app)),
      };
      this.profiles.set(key, p);
    }
    return p;
  }

  knobs(): Knobs {
    return getKnobs(this.db, knobDefaults(this.cfg));
  }

  // The site's alert level, as the gateway last published it (read at most once a second).
  alertNow(): Assessment {
    if (Date.now() - this.alertCache.at > 1000) this.alertCache = { at: Date.now(), v: readAssessment(this.db) };
    return this.alertCache.v;
  }

  start(): void {
    const n = recoverOrphans(this.db, this.id, this.cfg.maxAttempts) + recoverExpired(this.db, this.cfg.maxAttempts);
    if (n) log.warn("worker.recovered_jobs", { n });
    this.beat();
    this.timers.push(setInterval(() => this.beat(), 5_000));
    this.timers.push(setInterval(() => recoverExpired(this.db, this.cfg.maxAttempts), 10_000));
    this.timers.push(setInterval(() => prune(this.db, this.cfg.retainDays * 86_400_000), 10 * 60_000));
    this.timers.push(setInterval(() => this.follow(), 2_000));
    this.timers.push(
      setInterval(() => {
        try {
          sweepDirs(this.db, this.cfg.dataDir);
        } catch (e) {
          log.warn("release.sweep_failed", { error: (e as Error).message });
        }
      }, 3600_000),
    );
    if (this.cfg.opsIntervalS > 0) {
      // The first check comes one interval after start, at the level the site is at now.
      this.ops = { lastAt: Date.now(), lastLevel: this.alertNow().level };
      this.timers.push(setInterval(() => this.opsTick(), 5_000));
    }
    if (this.cfg.ipBans) {
      expireBans(this.db, this.cfg.dataDir);
      this.timers.push(setInterval(() => expireBans(this.db, this.cfg.dataDir), 60_000));
    }
    if (this.traffic) {
      const t = this.traffic;
      const warn = (what: string) => (e: unknown) => log.warn(`traffic.${what}_failed`, { error: (e as Error).message });
      this.timers.push(setInterval(() => void t.ingest(this.db).catch(warn("ingest")), 5_000));
      this.timers.push(setInterval(() => void t.prune(this.cfg.trafficRetainDays).catch(warn("prune")), 3600_000));
      // /info is served by the gateway, which can't open DuckDB: publish the public summary for it.
      const publish = () => void t.summary().then((s) => heartbeat(this.db, "traffic", s)).catch(warn("summary"));
      this.timers.push(setInterval(publish, 15_000));
      publish();
      void t.prune(this.cfg.trafficRetainDays).catch(warn("prune"));
    }
    this.loopDone = this.loop();
  }

  private beat(): void {
    renewLeases(this.db, this.id, this.cfg.leaseMs);
    heartbeat(this.db, "worker", {
      id: this.id,
      pid: process.pid,
      engine: this.engine.name,
      running: this.running.size,
      rss_mb: Math.round(process.memoryUsage().rss / 1048576),
      knobs: this.knobs(),
      release: this.serving,
      ...this.stats,
    });
  }

  // The ops agent's refresh rate follows the alert level: every IA_OPS_INTERVAL_S when calm,
  // every levels.<level>.ops_every_s (site/models.json) when raised, and straight away when
  // the level goes up.
  opsTick(now = Date.now()): boolean {
    const a = this.alertNow();
    if (rank(a.level) < rank(this.ops.lastLevel)) this.ops.lastLevel = a.level; // calmer: the next rise counts again
    // A rise the ops agent caused itself needs no check about it, now or when its hold ends.
    if (a.source === "ops" && rank(a.level) > rank(this.ops.lastLevel)) this.ops.lastLevel = a.level;
    // Out of thinking budget (src/budget.ts): no new request reaches a model, and the ops agent
    // keeps watch at the calm cadence instead of spending faster on a raised level.
    const broke = readBudget(this.db)?.state === "out";
    const everyS = opsEvery(broke ? "calm" : a.level, this.cfg.opsIntervalS, this.app.levels);
    const rose = !broke && rank(a.level) > rank(this.ops.lastLevel);
    if (!opsDue({ now, lastAt: this.ops.lastAt, everyS, level: broke ? "calm" : a.level, lastLevel: broke ? "calm" : this.ops.lastLevel, source: a.source })) return false;
    if (!this.scheduleOps(a.level, rose && a.source !== "ops" ? "level_rose" : "schedule")) return false;
    this.ops = { lastAt: now, lastLevel: a.level };
    return true;
  }

  scheduleOps(level: Level = this.alertNow().level, trigger: "schedule" | "level_rose" = "schedule"): boolean {
    const pending = this.db.prepare("SELECT 1 FROM jobs WHERE kind = 'ops' AND state IN ('queued','running')").get();
    if (pending) return false;
    enqueue(this.db, { kind: "ops", priority: 0, client: "ops", route: "ops", level, request: { at: new Date().toISOString(), trigger } });
    this.poke();
    return true;
  }

  poke(): void {
    this.wake?.();
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      const knobs = this.knobs();
      const spares = this.cfg.spares < 0 ? Math.ceil(knobs.concurrency / 2) : this.cfg.spares;
      // Warm processes for the level the site is at: when it goes up, the stronger model's
      // processes start and the calmer ones are let go.
      const level = this.alertNow().level;
      const want = new Map<string, { p: Profile; n: number }>();
      const keep = (p: Profile, n: number) => want.set(p.key, { p, n: Math.max(n, want.get(p.key)?.n ?? 0) });
      // A slot whose models take turns keeps warm processes for each of them, the spares shared
      // out: a model that always started cold would look slower than it is on the benchmark.
      const keepAll = (r: RouteConfig | null, n: number) => {
        const models = this.rotationFor("http", r, level)?.models ?? [undefined];
        for (const m of models) keep(this.profileFor("http", r, level, m), Math.ceil(n / models.length));
      };
      keepAll(null, spares);
      for (const r of this.app.routes) if (r.spares) keepAll(r, r.spares);
      for (const [key, p] of this.spared) if (!want.has(key)) this.engine.setSpares(p, 0);
      for (const { p, n } of want.values()) this.engine.setSpares(p, n);
      if (want.size !== this.spared.size || [...want.keys()].some((k) => !this.spared.has(k))) this.spared = new Map([...want].map(([k, v]) => [k, v.p]));

      while (!this.stopping && this.running.size < knobs.concurrency) {
        let job: JobRow | null;
        try {
          job = claim(this.db, this.id, this.cfg.leaseMs, this.serving || null);
        } catch (e) {
          log.error("worker.claim_failed", { error: (e as Error).message });
          break;
        }
        if (!job) break;
        this.launch(job);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, this.cfg.pollMs);
        this.wake = () => (clearTimeout(t), resolve());
      });
      this.wake = null;
    }
  }

  private launch(job: JobRow): void {
    const abort = new AbortController();
    const done = this.process(job, abort)
      .catch((e) => log.error("worker.process_crashed", { job: job.id, error: (e as Error).stack }))
      .finally(() => {
        this.running.delete(job.id);
        this.poke();
      });
    this.running.set(job.id, { job, abort, done });
  }

  private async process(job: JobRow, abort: AbortController): Promise<void> {
    const t0 = Date.now();
    const timer = setTimeout(() => abort.abort(), this.cfg.jobTimeoutMs);
    const knobs = this.knobs();
    // The ops agent reads; a request writes what its route's grant allows (src/grants.ts), below.
    let tx = this.store.txn(true);
    let route: RouteConfig | null = null;
    let profile: Profile;
    let message: string;
    let req: NormalizedRequest | null = null;
    let sealed: SealedMap | undefined;
    let access: { decoy_allowed?: boolean; alert?: { visitor?: string[] }; copying?: { trap_street?: boolean } } | undefined; // computed by the gateway when the request was queued
    let reflexRun: ReflexRun | undefined; // what learn_reflex asked for in this run (src/reflex.ts)
    let duress: DuressRun | undefined; // where this request could be handed up, and whether it was (src/duress.ts)
    let trapRun: TrapRun | undefined; // on a route with trap streets: whether this is one, and what mark_copier asked for (src/traps.ts)
    let adminRun: AdminRun | undefined; // the owner's request to change the models (src/admin.ts): what set_models staged
    let authRun: AuthRun | undefined; // in an app with accounts: the password this run proved, the session it asked for (src/auth.ts)

    const level: Level = isLevel(job.level) ? job.level : "calm";
    if (job.kind === "http") {
      const parsed = JSON.parse(job.request) as NormalizedRequest & { access?: typeof access; admin?: boolean };
      const { access: a, admin: byOwner, ...request } = parsed;
      access = a;
      req = request;
      route = matchRoute(this.app, req.method, req.path);
      // The owner's request to change the models (src/admin.ts). The gateway queued it only after
      // checking their key, and marked it; a job on this route without the mark was queued by
      // something else, and changes nothing.
      if (route?.admin === true) return this.admin(job, req, byOwner === true, abort, timer, t0);
      // The platform picked this request for a trap street (the gateway did, from a secret the
      // model never sees): only then may the route's trap column be written (src/grants.ts).
      if (trapRoute(route)) trapRun = { copying: !!access?.copying, trap_street: access?.copying?.trap_street === true, item: itemOf(route, req) };
      // What the route doesn't need to read, it reads as NULL (site/app.json "hide").
      tx = this.store.txn(false, false, guardFor(this.app, route, req.user?.id, { trapStreet: trapRun?.trap_street === true }), this.checks, route?.hide ?? null);
      // A request asked to run on one of the site's models (the inspector's retry; the gateway
      // checked it is one) runs on it, without taking anyone's turn. Never the owner's admin route.
      const pin = job.pin && modelChoices(this.app).some((c) => c.model === job.pin) ? job.pin : null;
      profile = this.profileFor("http", route, level, pin ?? this.nextInTurn("http", route, level));
      try {
        sealed = job.sealed ? (JSON.parse(job.sealed) as SealedMap) : undefined;
      } catch {
        /* treated as none */
      }
      if (reflexRoute(route)) reflexRun = {};
      // Hand-ups (src/duress.ts): whether this request could still go to a stronger model, and
      // whether it already has (then this model reads it as the one it was handed up to).
      if (duressOn(this.app)) {
        const prior = parsePrior(job.handup);
        const g = handUpGate(this.db, this.app, { route, level, client: job.client, addr: job.addr ?? "", prior });
        duress = { from: { level, model: profile.model, effort: profile.effort }, to: g.to, ...(g.to ? {} : { why_not: g.why }), ...(prior ? { prior } : {}) };
      }
      const writes = writesFor(this.app, route);
      // Accounts (src/auth.ts). A password came sealed with the request: on a route that may
      // store a password hash (sign-up), it is hashed here, for the agent to store by its
      // placeholder. Checking one, and starting a session, are tools the agent calls.
      const acc = this.app.accounts;
      if (acc) authRun = {};
      if (acc && sealed?.password?.secret && mayWrite(writes, acc.table, acc.password)) {
        const plain = openSecret(sealed.password.value, sessionSecretOf(this.cfg));
        if (plain !== null) sealed = { ...sealed, password_hash: { value: await hashPassword(plain), columns: [`${acc.table}.${acc.password}`] } };
      }
      message = httpUserMessage(req, access, sealed, writes === "*" ? undefined : (writes ?? "nothing"), duress ? handUpBlock(duress) : undefined);
    } else {
      profile = this.profileFor("ops", null, "calm", this.nextInTurn("ops", null));
      let trigger = "schedule";
      try {
        trigger = String(JSON.parse(job.request).trigger ?? "schedule");
      } catch {}
      message = opsUserMessage(metrics(this.db, 300), knobs, new Date().toISOString(), this.opsAlert(trigger), budgetForOps(this.db), releasesForOps(this.db), reflexesOn(this.app) ? (reflexesForOps(this.db, this.serving) ?? undefined) : undefined);
    }

    const trace = new Trace(this.db, job.id, job.trace);
    // The stronger model's first go at a handed-up request is marked with its name, and waited in
    // line since the request went back in the queue, not since it arrived.
    const upNow = !!duress?.prior && !trace.steps.some((s) => s.kind === "attempt" && s.model);
    trace.add({ kind: "attempt", n: job.attempts, queued_ms: Math.max(0, (job.started_at ?? t0) - (upNow ? duress!.prior!.up_at : job.created_at)), ...(upNow ? { model: profile.model } : {}), on: profile.model });
    // A copier's run says so from its first step (src/traps.ts): whatever becomes of it, nobody but
    // the owner sees its steps, size or cost.
    if (trapRun?.copying) trace.add({ kind: "trap", copier: true, trap_street: trapRun.trap_street, marked: false, planted: 0 });
    const ctx: ToolContext = { db: this.db, cfg: this.cfg, app: this.app, job, tx, knobDefaults: knobDefaults(this.cfg), trace, traffic: this.traffic, sealed, reflex: reflexRun, trap: trapRun, duress, auth: authRun, rows: job.kind === "http" ? new Map<string, string>() : undefined };
    let stats: RunStats | null = null;
    let started = false; // the engine has the run: from here on it may cost money
    try {
      // The deadline is enforced here, not trusted to the engine: a hung run
      // releases its slot on time even if the engine ignores the signal.
      const deadline = new Promise<never>((_, reject) =>
        abort.signal.addEventListener("abort", () => reject(new EngineError("timed out", false)), { once: true }),
      );
      const maxTurns = Math.min(profile.maxTurns, route?.max_turns ?? profile.maxTurns);
      started = true;
      const res = await Promise.race([this.engine.run(profile, message, ctx, abort.signal, { maxTurns }), deadline]);
      if (abort.signal.aborted) throw new EngineError("timed out", false);
      stats = res.stats;

      const traceResult = (status: number) =>
        trace.add({ kind: "result", status, turns: res.stats.turns, cost_usd: res.stats.cost_usd, warm: res.stats.warm, model: res.stats.model });

      if (job.kind === "ops") {
        traceResult(200);
        const out = res.output as { healthy: boolean; summary: string; actions: string[] };
        event(this.db, out.healthy ? "info" : "warn", "ops.check", { ...out, job: job.id, cost_usd: stats.cost_usd });
        complete(this.db, job.id, { status: 200, content_type: "application/json", body: JSON.stringify(out), cache: "none" }, stats);
        log.info("ops.check", { healthy: out.healthy, summary: out.summary, actions: out.actions });
        return;
      }

      // The model handed the request up (src/duress.ts): what it answered is thrown away with its
      // writes, and the request goes back in the queue for the stronger model.
      if (duress?.handedUp) return this.handUp(job, duress, trace, tx, t0, stats);

      // Rows the agent staged with db_rows go where it wrote their placeholders, before anything
      // else looks at the answer.
      const out = res.output as { body?: unknown } | null;
      let response = sanitizeResponse(out && typeof out.body === "string" ? { ...out, body: fillRows(out.body, ctx.rows) } : out);
      let decoyed = false;
      let wrote = 0;
      const isDecoy = wantsDecoy(res.output, response);
      // An answer the agent says it made up for a copier (src/traps.ts): served only on an item
      // the platform picked for a trap street, on a route that has them; anywhere else refused.
      const trap = isDecoy ? ({ declared: false } as const) : finishTrap(res.output, response, trapRun);
      let trapDone: { planted: number; marked: boolean } = { planted: 0, marked: false };
      if (isDecoy) {
        decoyed = true;
        // A decoy (src/decoy.ts). Whether it is served or replaced by a plain 404, nothing it
        // wrote is committed: a made-up answer never changes real data.
        const d = finishDecoy(this.db, response, { route, allowed: access?.decoy_allowed === true }, { client: job.client, job: job.id, route: job.route });
        trace.add({ kind: "decoy", served: d.served, canaries: d.served ? d.canaries : [], discarded: tx.pendingWrites().length, ...(d.served ? {} : { why: d.why }) });
        if (!d.served) log.warn("decoy.refused", { job: job.id, route: job.route, why: d.why });
        response = d.response;
      } else if (trap.declared && !trap.served) {
        // A made-up answer where the platform didn't pick one: thrown away with everything the run
        // wrote, like a refused decoy, and a 502, so whoever asked can simply try again.
        trace.add({ kind: "trap", copier: !!trapRun?.copying, trap_street: !!trapRun?.trap_street, marked: false, planted: 0, refused: trap.why, discarded: tx.pendingWrites().length });
        log.warn("trap.refused", { job: job.id, route: job.route, why: trap.why });
        response = trap.response;
      } else if (response.status < 500) {
        const writes = tx.pendingWrites();
        const conflict = tx.commit();
        if (conflict) {
          // Someone changed what this run read. Re-run it against fresh state.
          trace.add({ kind: "conflict", key: conflict });
          this.stats.requeued++;
          const r = requeue(this.db, job.id, `write conflict on ${conflict}`, this.cfg.maxAttempts + 1);
          log.warn("job.conflict", { job: job.id, key: conflict, now: r });
          if (r === "failed" && duress?.prior) this.decide(duress.prior, null, "failed", trace, stats, profile.model);
          return;
        }
        if (writes.length) trace.add({ kind: "commit", writes });
        this.tripwires(job, tx.tripwires, trace, { model: profile.model, effort: profile.effort, level });
        wrote = writes.length;
        if (trap.declared) response = trap.response; // never cached
        trapDone = this.trapStreets(job, req, trapRun, trap, trace);
        // A session the agent started or ended (src/auth.ts): the platform allowed it when the
        // tool was called; it takes effect now that the run has answered and its writes stand.
        // The gateway sets the cookie, for the visitor whose request this was and nobody else.
        const s = authRun?.session;
        if (s && (s === "end" || response.status < 400)) response = { ...response, session: s, cache: "none", cache_ttl_s: 0 };
      }
      // A reflex the agent asked for (src/reflex.ts): learned now that the run has answered, if
      // that answer is a plain refusal, so the gateway turns the next one away without a run.
      if (reflexRun?.proposal) {
        const p = reflexRun.proposal;
        const r = learnReflex(this.db, p, { route: job.route, status: response.status, decoy: decoyed, wrote, client: job.client, addr: job.addr ?? "", job: job.id, release: job.release });
        trace.add({ kind: "reflex", learned: r.learned, where: p.field, op: p.op, minutes: p.minutes, ...(r.learned ? { id: r.id, extended: r.extended } : { why_not: r.why }) });
        if (!r.learned) log.info("reflex.not_learned", { job: job.id, route: job.route, why: r.why });
      }
      traceResult(response.status);
      // A request handed up to this model (src/duress.ts): what it made of the suspicion. Its own
      // word (`trick` in its output), or what it did: turning the visitor away, or a decoy.
      if (duress?.prior) {
        const verdict = verdictOf({ trick: (res.output as { trick?: unknown } | null)?.trick, status: response.status, failed: false, decoy: response.decoy === true, restricted: !!duress.restricted });
        this.decide(duress.prior, response.status, verdict, trace, stats, profile.model);
      }
      // An answer for a visitor who could be given a decoy, or for a copier on a route with trap
      // streets, is theirs alone, even one the agent made up without saying so: it never goes in
      // the shared cache.
      // Nor does an answer from a release that stopped being live while this run was going (a
      // rollback): the cache would hand it out under the release that replaced it.
      // Nor one to a request a model suspected was a trick (src/duress.ts).
      // Nor one from a model the request asked for (the inspector's retry): a comparison, for the one who asked.
      if (req && (req.method === "GET" || req.method === "HEAD") && response.cache === "public" && !job.pin && access?.decoy_allowed !== true && !trapRun?.copying && !duress?.prior && (!job.release || liveRelease(this.db)?.release === job.release)) {
        const floor = route?.shared ? knobs.cache_floor_s : 0;
        const ttl = Math.max(response.cache_ttl_s ?? 0, floor);
        cachePut(this.db, cacheKey(req.method, req.path, req.query), response, ttl, route?.stale_ok ? {} : tx.deps);
        // Teach the edge what this path reads, so nginx can cache it until that data changes.
        if (response.status < 400) noteEdgeRoute(this.db, `GET ${req.path}`, route?.stale_ok ? "-" : Object.keys(tx.deps));
      }
      complete(this.db, job.id, response, stats);
      this.stats.completed++;
      log.info("job.done", {
        job: job.id,
        route: job.route,
        status: response.status,
        ms: Date.now() - t0,
        queue_ms: (job.started_at ?? t0) - job.created_at,
        warm: stats.warm,
        turns: stats.turns,
        cost_usd: stats.cost_usd,
        cache_read: stats.cache_read_tokens,
        ...(trapDone.planted || trapDone.marked ? { trap: trapDone } : {}),
      });
    } catch (e) {
      const err = e as EngineError & { stats?: RunStats };
      stats = err.stats ?? stats;
      // Handed up, then the run went wrong (it kept calling tools until the deadline, or never
      // produced an answer): the hand-up stands, and the stronger model gets a fresh run.
      if (duress?.handedUp) return this.handUp(job, duress, trace, tx, t0, stats);
      if (this.stopping && abort.signal.aborted) {
        requeue(this.db, job.id, "worker shutting down", this.cfg.maxAttempts + 1);
        return;
      }
      const timedOut = abort.signal.aborted;
      if (!timedOut && err.retryable && job.attempts < this.cfg.maxAttempts) {
        trace.add({ kind: "retry", reason: err.message });
        this.stats.requeued++;
        const r = requeue(this.db, job.id, err.message, this.cfg.maxAttempts);
        log.warn("job.retry", { job: job.id, error: err.message });
        if (r === "failed" && duress?.prior) this.decide(duress.prior, null, "failed", trace, stats, profile.model);
        return;
      }
      this.stats.failed++;
      trace.add({ kind: "error", message: timedOut ? "timed out" : (err.message ?? String(e)) });
      if (err.auth) {
        if (Date.now() - this.stats.auth_failed_at > 60_000) {
          log.error("model.auth_failed", {
            error: err.message,
            fix: "Claude Code has no working credentials. Set ANTHROPIC_API_KEY in /etc/intelligent-app/env (or CLAUDE_CODE_USE_BEDROCK=1 + AWS_REGION with an instance role, or AI_GATEWAY_API_KEY for the Vercel AI Gateway), then: sudo systemctl restart ia-worker",
          });
        }
        this.stats.auth_failed_at = Date.now();
      }
      if (ctx.billing) {
        if (Date.now() - this.stats.billing_failed_at > 60_000) {
          log.error("model.billing_failed", {
            error: err.message,
            fix: "The model provider refused the run for want of credit. Top up the account behind the configured key (Anthropic console, or the Vercel AI Gateway's credits); nothing is charged to the thinking budget for these runs.",
          });
        }
        this.stats.billing_failed_at = Date.now();
      }
      const response = timedOut
        ? errorResponse(504, "This took too long. Please try again.")
        : errorResponse(502, "Something went wrong handling this request.");
      fail(this.db, job.id, err.message ?? String(e), response, stats);
      if (duress?.prior) this.decide(duress.prior, response.status, "failed", trace, stats, profile.model);
      event(this.db, "error", "job.failed", { job: job.id, route: job.route, error: err.message });
      log.error("job.failed", { job: job.id, route: job.route, error: err.message, ms: Date.now() - t0 });
    } finally {
      clearTimeout(timer);
      // Writes outside the route's grant, whatever became of the run: they count against the
      // visitor whose request led to them (src/grants.ts).
      if (tx.refusals.length) recordRefusals(this.db, job, tx.refusals);
      // Every attempt's bill goes in the ledger (src/budget.ts), whatever became of the run.
      if (started) this.charge(job, stats, { cut: !ctx.billing && (abort.signal.aborted || (trace.turn ?? 0) > 0), flagged: !!access?.alert?.visitor?.length, level, model: profile.model });
    }
  }

  // The owner's request to change which models run the loop (src/admin.ts). A model reads it, on
  // the release's own ops model, with two tools: the catalog, and set_models, which tries each new
  // model before it stages the change. The change is applied here, once the run has answered below
  // 400: kept in the platform's database, and in force for the next job this worker claims.
  private async admin(job: JobRow, req: NormalizedRequest, byOwner: boolean, abort: AbortController, timer: NodeJS.Timeout, t0: number): Promise<void> {
    const trace = new Trace(this.db, job.id, job.trace);
    const profile = this.profileFor("admin", null);
    trace.add({ kind: "attempt", n: job.attempts, queued_ms: Math.max(0, (job.started_at ?? t0) - job.created_at), on: profile.model });
    let stats: RunStats | null = null;
    let started = false;
    let runCtx: ToolContext | null = null; // the run's context, for what the engine noted on it (ctx.billing)
    const stored = readPicks(this.db);
    const run: AdminRun = { current: stored.picks, usd: 0, catalog: this.catalog, base: this.base, probe: async () => ({ model: "", ok: false, ms: 0, usd: 0 }) };
    try {
      if (!byOwner) throw new EngineError("an admin job the gateway didn't mark as the owner's", false);
      const ctx: ToolContext = { db: this.db, cfg: this.cfg, app: this.app, job, tx: this.store.txn(true), knobDefaults: knobDefaults(this.cfg), trace, traffic: null, admin: run };
      runCtx = ctx;
      run.probe = async (model) => {
        const p = await this.probe(model, { ...ctx, trace: undefined, admin: undefined }, abort.signal);
        run.usd += p.usd;
        return p;
      };
      const list = this.catalog.on ? await this.catalog.list() : null;
      const message = adminUserMessage(req, adminContext(this.base, stored, this.cfg, this.catalog, list));
      const deadline = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new EngineError("timed out", false)), { once: true }));
      started = true;
      const res = await Promise.race([this.engine.run(profile, message, ctx, abort.signal, { maxTurns: profile.maxTurns }), deadline]);
      if (abort.signal.aborted) throw new EngineError("timed out", false);
      stats = res.stats;
      const response = sanitizeResponse(res.output);
      response.cache = "none";
      if (run.change && response.status < 400) {
        const c = run.change;
        writePicks(this.db, c.picks, { by: `admin:${job.id}`, job_id: job.id, note: c.note, probes: c.probes });
        this.repick();
        trace.add({ kind: "models", picks: Object.fromEntries(slotViews(this.base, c.picks, this.cfg).map((s) => [s.slot, s.model])), trials: c.probes.map((p) => ({ model: p.model, ok: p.ok, ms: p.ms })) });
        log.warn("models.changed", { job: job.id, picks: c.picks, note: c.note });
      }
      trace.add({ kind: "result", status: response.status, turns: stats.turns, cost_usd: stats.cost_usd + run.usd, warm: stats.warm, model: stats.model });
      complete(this.db, job.id, response, stats);
      this.stats.completed++;
      log.info("job.done", { job: job.id, route: job.route, status: response.status, ms: Date.now() - t0, turns: stats.turns, cost_usd: stats.cost_usd, changed: !!run.change && response.status < 400 });
    } catch (e) {
      const err = e as EngineError & { stats?: RunStats };
      stats = err.stats ?? stats;
      const timedOut = abort.signal.aborted;
      this.stats.failed++;
      trace.add({ kind: "error", message: timedOut ? "timed out" : (err.message ?? String(e)) });
      // The owner is the one asking, so the answer says what went wrong.
      const response = timedOut ? errorResponse(504, "This took too long. Nothing was changed.") : errorResponse(502, `The model that reads this request couldn't answer: ${String(err.message ?? e).slice(0, 200)}. Nothing was changed. \`ia models reset\` on the machine puts every slot back on the release's models.`);
      fail(this.db, job.id, err.message ?? String(e), response, stats);
      event(this.db, "error", "job.failed", { job: job.id, route: job.route, error: err.message });
      log.error("job.failed", { job: job.id, route: job.route, error: err.message, ms: Date.now() - t0 });
    } finally {
      clearTimeout(timer);
      if (started) this.charge(job, stats, { cut: abort.signal.aborted && !runCtx?.billing, flagged: false, level: "calm", model: profile.model, extra: run.usd });
    }
  }

  // A model's trial before it may run the loop (src/admin.ts): one real run through the engine
  // that has to call a tool and give back, as its structured answer, the code the tool returned.
  private async probe(model: string, ctx: Parameters<Engine["run"]>[2], signal: AbortSignal): Promise<ProbeResult> {
    const code = randomBytes(4).toString("hex");
    const seen = { called: false };
    const t0 = Date.now();
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, 60_000);
    let usd = 0;
    try {
      const timeout = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("no answer within 60 s")), { once: true }));
      const res = await Promise.race([this.engine.run(probeProfile(model, code, seen), "Run the check now.", ctx, abort.signal, { maxTurns: 4 }), timeout]);
      usd = Number.isFinite(res.stats.cost_usd) ? res.stats.cost_usd : 0;
      const got = (res.output as { code?: unknown } | null)?.code;
      if (!seen.called) return { model, ok: false, ms: Date.now() - t0, usd, error: "it answered without calling the tool it was given" };
      if (got !== code) return { model, ok: false, ms: Date.now() - t0, usd, error: "it called the tool but didn't return the structured answer the loop needs" };
      return { model, ok: true, ms: Date.now() - t0, usd };
    } catch (e) {
      const err = e as EngineError & { stats?: RunStats };
      usd = err.stats && Number.isFinite(err.stats.cost_usd) ? err.stats.cost_usd : 0;
      return { model, ok: false, ms: Date.now() - t0, usd, error: String(err.message ?? e).replace(/\s+/g, " ").slice(0, 240) };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }

  // The request agent handed its request up (src/duress.ts). Nothing it wrote is committed (the
  // transaction is simply never committed), nothing it answered is kept, no reflex it asked for is
  // learned: the request goes back in the queue at once for the stronger
  // model, which reads it from scratch. Its bill is charged like any run's (the finally block).
  private handUp(job: JobRow, d: DuressRun, trace: Trace, tx: Txn, t0: number, stats: RunStats | null): void {
    const h = d.handedUp!;
    const to = d.to!;
    const discarded = tx.pendingWrites().length;
    trace.add({ kind: "handup", from: d.from.model, to: to.model, why: h.why, ...(discarded ? { discarded } : {}), ...(stats ? { turns: stats.turns, cost_usd: stats.cost_usd } : {}) });
    const now = Date.now();
    try {
      noteHandedUp(this.db, h.id, { first_ms: now - t0, first_usd: stats && Number.isFinite(stats.cost_usd) ? stats.cost_usd : null }, now);
    } catch (e) {
      log.warn("duress.note_failed", { job: job.id, error: (e as Error).message });
    }
    const prior: Prior = { id: h.id, why: h.why, from: d.from, at: h.at, up_at: now };
    handUpJob(this.db, job.id, to.level, prior);
    this.stats.handed_up++;
    log.info("duress.handed_up", { job: job.id, route: job.route, why: h.why, from: d.from.model, to: to.model });
    this.poke();
  }

  // What the stronger model made of a request handed up to it (src/duress.ts): kept with the
  // hand-up, and shown among the run's steps. A trick flags the visitor and counts toward the
  // site's alert level from the record (src/threat.ts).
  private decide(prior: Prior, status: number | null, verdict: ReturnType<typeof verdictOf>, trace: Trace, stats: RunStats | null, model: string): void {
    try {
      decideHandUp(this.db, prior.id, { status, verdict, second_usd: stats && Number.isFinite(stats.cost_usd) ? stats.cost_usd : null });
    } catch (e) {
      log.warn("duress.decide_failed", { handup: prior.id, error: (e as Error).message });
    }
    trace.add({ kind: "verdict", verdict, by: model, from: prior.from.model });
    if (verdict === "trick") log.warn("duress.trick", { handup: prior.id, model, why: prior.why });
  }

  // After a commit on a route with trap streets (src/traps.ts): keep what was made up as
  // fingerprints, apply mark_copier, and mark the run's steps as a copier's (shown to nobody but
  // the owner: they would tell a copier which answers to doubt). Never throws.
  private trapStreets(job: JobRow, req: NormalizedRequest | null, run: TrapRun | undefined, trap: ReturnType<typeof finishTrap>, trace: Trace): { planted: number; marked: boolean } {
    if (!run) return { planted: 0, marked: false };
    let planted = 0;
    let marked = false;
    try {
      if (trap.declared && trap.served)
        planted = recordTraps(this.db, { job_id: job.id, route: job.route, client: job.client, addr: job.addr ?? "", user_id: req?.user?.id ?? null, item: run.item, passages: trap.passages });
      if (run.mark) {
        markCopier(this.db, { client: job.client, user_id: req?.user?.id ?? null, addr: job.addr ?? "", job_id: job.id, route: job.route, why: run.mark.why });
        marked = true;
      }
    } catch (e) {
      log.warn("trap.record_failed", { job: job.id, error: (e as Error).message });
    }
    // (a copier's run is marked as one from its start; this is what became of it)
    if (marked || trap.declared)
      trace.add({ kind: "trap", copier: run.copying, trap_street: run.trap_street, marked, planted, ...(trap.declared && trap.served && trap.unmatched ? { unmatched: trap.unmatched } : {}) });
    return { planted, marked };
  }

  // What the app's own checks found in a run's committed writes (src/tripwires.ts): counted for
  // the scoreboard; a trip is kept, shown in the run's steps (the visitor sees their own), and
  // the owner is told. Flagging the visitor and raising the alert level follow from the record.
  private tripwires(job: JobRow, found: CheckResult, trace: Trace, o: { model: string; effort: string; level: Level }): void {
    for (const e of found.errors) {
      const last = this.checkErrors.get(e.tripwire) ?? 0;
      if (Date.now() - last < 10 * 60_000) continue;
      this.checkErrors.set(e.tripwire, Date.now());
      log.error("tripwire.failed", { tripwire: e.tripwire, error: e.error });
      try {
        event(this.db, "error", "tripwire.failed", { tripwire: e.tripwire, error: e.error });
      } catch {}
    }
    if (!found.checked.length && !found.trips.length) return;
    const run: TripRun = { job_id: job.id, route: job.route, by: "agent", client: job.client, addr: job.addr ?? "", model: o.model, effort: o.effort, level: o.level, release: job.release ?? (this.serving || null) };
    recordTrips(this.db, run, found);
    if (!found.trips.length) return;
    const title = (id: string) => this.app.tripwires?.find((t) => t.id === id)?.title ?? id;
    trace.add({ kind: "tripwire", tripped: [...new Set(found.trips.map((t) => t.tripwire))].map((id) => ({ id, title: title(id) })) });
    log.warn("tripwire.tripped", { job: job.id, route: job.route, tripwires: found.trips.map((t) => t.tripwire), model: o.model, level: o.level });
    try {
      const esc = tripEscalation(this.db, this.app, run, found.trips);
      if (esc) void fileEscalation(this.db, this.cfg, this.app.name, { severity: "high", ...esc, job_id: job.id }).catch((e) => log.warn("tripwire.escalate_failed", { error: (e as Error).message }));
    } catch (e) {
      log.warn("tripwire.escalate_failed", { error: (e as Error).message });
    }
  }

  // What one attempt cost. A run that ended without a bill but had got going (timed out,
  // stopped at its turn limit, crashed after the model answered) is charged the recent
  // average for its model, marked as a guess; one that never reached the model, nothing.
  private charge(job: JobRow, stats: RunStats | null, o: { cut: boolean; flagged: boolean; level: Level; model: string; extra?: number }): void {
    try {
      const billed = stats && Number.isFinite(stats.cost_usd) ? stats.cost_usd : null;
      const usd = (billed ?? (o.cut ? estimateUsd(this.db, o.model) : 0)) + (o.extra ?? 0); // extra: a new model's trial runs (src/admin.ts)
      recordSpend(this.db, {
        job_id: job.id,
        kind: job.kind,
        client: job.client,
        addr: job.addr ?? "",
        flagged: job.kind === "http" && o.flagged,
        level: o.level,
        model: stats?.model ?? o.model,
        usd,
        estimated: billed === null,
      });
    } catch (e) {
      log.warn("budget.charge_failed", { job: job.id, error: (e as Error).message });
    }
  }

  // What the ops agent is told about the alert level: where it is, why, what it changes.
  private opsAlert(trigger: string) {
    const a = readAssessment(this.db);
    const m = levelSettings(this.app, null, a.level);
    return {
      level: a.level,
      since: new Date(a.since).toISOString(),
      set_by: a.source,
      this_check: trigger === "level_rose" ? "started because the level went up" : "on schedule",
      why: a.auto.why,
      signals_last_5_min: a.signals,
      signals_now: a.now,
      steps_down_at: a.steps_down_at ? new Date(a.steps_down_at).toISOString() : null,
      operator_hold: a.pin ? { level: a.pin.level, until: new Date(a.pin.until).toISOString(), reason: a.pin.reason } : null,
      your_floor: a.floor ? { level: a.floor.level, until: new Date(a.floor.until).toISOString(), reason: a.floor.reason } : null,
      requests_run_on: `${m.model}, ${m.effort} effort${m.advisor_model ? `, advisor ${m.advisor_model}` : ""}`,
      levels_configured: !!this.app.levels && Object.keys(this.app.levels).length > 0,
      ...(duressOn(this.app) ? { hand_ups_last_hour: (() => {
        try {
          return duressForOps(this.db);
        } catch {
          return null;
        }
      })() } : {}),
      next_check_in_s: opsEvery(a.level, this.cfg.opsIntervalS, this.app.levels),
    };
  }

  // Graceful stop: stop claiming, let running jobs finish for up to graceMs,
  // then abort and re-queue the rest so another worker run picks them up.
  async stop(graceMs = 60_000): Promise<void> {
    this.stopping = true;
    this.poke();
    for (const t of this.timers) clearInterval(t);
    await this.loopDone;
    const all = Promise.all([...this.running.values()].map((r) => r.done));
    const timeout = new Promise((r) => setTimeout(r, graceMs).unref());
    await Promise.race([all, timeout]);
    for (const r of this.running.values()) r.abort.abort();
    await all;
    await this.engine.close();
    if (this.traffic) {
      await this.traffic.ingest(this.db).catch(() => {});
      this.traffic.close();
    }
  }

  get inFlight(): number {
    return this.running.size;
  }
}

// A traffic log that can't be opened is logged and left off; the site runs without it.
export async function openTraffic(cfg: Config): Promise<TrafficStore | null> {
  if (!cfg.traffic) return null;
  try {
    return await TrafficStore.open(cfg.dataDir, cfg.clientSalt);
  } catch (e) {
    log.error("traffic.open_failed", { error: (e as Error).message });
    return null;
  }
}

// Claude is the engine: every request that needs judgement is read whole by a Claude model, which
// writes the response. The mock engine is a script for tests and for trying the stack without a
// key, and says so loudly, as does every answer it gives (x-ia-engine: mock).
export function makeEngine(cfg: Config): Engine {
  if (cfg.engine !== "mock" && cfg.engine !== "claude") log.warn("engine.unknown", { engine: cfg.engine, using: "claude" });
  if (cfg.engine === "mock") {
    log.warn("engine.mock", { note: "IA_ENGINE=mock: a script answers instead of Claude. Unset IA_ENGINE and set ANTHROPIC_API_KEY for the model." });
    return new MockEngine();
  }
  return new ClaudeEngine(cfg);
}

// ---------- entrypoint ----------

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = openDb(config.dataDir);
  const store = await AppStore.open(config.dataDir, config.siteDir, db);
  const worker = new Worker(db, store, config, makeEngine(config));
  worker.traffic = await openTraffic(config);
  worker.start();
  log.info("worker.started", { id: worker.id, engine: config.engine, concurrency: worker.knobs().concurrency });
  process.on("SIGHUP", () => {
    try {
      void worker.reload().catch((e) => log.error("reload.failed", { error: (e as Error).message }));
    } catch (e) {
      // keep running with the previous config; the message lists every problem
      log.error("reload.failed", { error: (e as Error).message });
    }
  });
  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info("worker.stopping", { sig, in_flight: worker.inFlight });
    await worker.stop(Number(process.env.IA_STOP_GRACE_MS ?? 60_000));
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
