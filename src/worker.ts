import { createHash, randomBytes } from "node:crypto";
import type { SealedMap } from "./auth.ts";
import { expireBans } from "./bans.ts";
import { cacheKey, cachePut } from "./cache.ts";
import { type AppConfig, type Config, config, effectiveModels, loadApp, matchRoute, type RouteConfig } from "./config.ts";
import { type DB, event, getKnobs, heartbeat, knobDefaults, type Knobs, noteEdgeRoute, openDb } from "./db.ts";
import { ClaudeEngine, EngineError } from "./engine/claude.ts";
import { MockEngine } from "./engine/mock.ts";
import type { Engine, Profile } from "./engine/types.ts";
import { log } from "./log.ts";
import { metrics } from "./metrics.ts";
import { httpSystemPrompt, httpUserMessage, OPS_SCHEMA, opsSystemPrompt, opsUserMessage, RESPONSE_SCHEMA } from "./prompt.ts";
import { claim, complete, enqueue, errorResponse, fail, prune, recoverExpired, recoverOrphans, renewLeases, requeue } from "./queue.ts";
import { AppStore } from "./store.ts";
import { toolsFor } from "./tools.ts";
import { Trace } from "./trace.ts";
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
    if (ALLOWED_HEADER.test(k) && typeof v === "string" && !/[\r\n]/.test(v)) headers[k.toLowerCase()] = v;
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

export class Worker {
  readonly id = `worker-${process.pid}-${randomBytes(3).toString("hex")}`;
  private db: DB;
  private store: AppStore;
  private cfg: Config;
  private engine: Engine;
  private app!: AppConfig;
  private instructions!: string;
  private profiles = new Map<string, Profile>();
  private running = new Map<string, { job: JobRow; abort: AbortController; done: Promise<void> }>();
  private stopping = false;
  private wake: (() => void) | null = null;
  private timers: NodeJS.Timeout[] = [];
  private loopDone: Promise<void> | null = null;
  private stats = { started: Date.now(), completed: 0, failed: 0, requeued: 0, auth_failed_at: 0 };
  // The page-view log (traffic.duckdb). This process is its only writer; null = off or failed to open.
  traffic: TrafficStore | null = null;

  constructor(db: DB, store: AppStore, cfg: Config, engine: Engine) {
    this.db = db;
    this.store = store;
    this.cfg = cfg;
    this.engine = engine;
    this.loadConfig();
  }

  // Re-read site/APP.md, app.json, models.json and apply new migrations (SIGHUP).
  async reload(): Promise<void> {
    const { app } = loadApp(this.cfg.siteDir); // validate before touching anything
    void app;
    const applied = await this.store.migrate(this.db);
    if (applied.length) event(this.db, "info", "store.migrated", { migrations: applied });
    this.loadConfig();
  }

  private loadConfig(): void {
    const { app, instructions } = loadApp(this.cfg.siteDir);
    this.store.setHidden(app.hidden_columns);
    // Spares were started with the old instructions; let them go.
    for (const p of this.profiles.values()) this.engine.setSpares(p, 0);
    this.app = app;
    this.instructions = instructions;
    this.profiles.clear();
    log.info("worker.app_loaded", { app: app.name, routes: app.routes.length, models: effectiveModels(app) });
  }

  profileFor(kind: "http" | "ops", route: RouteConfig | null): Profile {
    const model = kind === "ops" ? this.app.ops_model : (route?.model ?? this.app.model);
    const effort = kind === "ops" ? this.app.ops_effort : (route?.effort ?? this.app.effort);
    const pickRoute = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);
    const advisorModel =
      (kind === "ops" ? this.app.ops_advisor_model : pickRoute(route?.advisor_model, this.app.advisor_model)) ?? null;
    const fallbackModel =
      (kind === "ops" ? this.app.ops_fallback_model : pickRoute(route?.fallback_model, this.app.fallback_model)) ?? null;
    // Process-level turn cap is app-wide; a route's lower max_turns is enforced
    // per run, so routes that differ only in turn limits share warm processes.
    const maxTurns = kind === "ops" ? 12 : this.app.max_turns;
    const systemPrompt = kind === "ops" ? opsSystemPrompt(this.app, this.store.schema()) : httpSystemPrompt(this.app, this.instructions, this.store.schema());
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
        schema: (kind === "ops" ? OPS_SCHEMA : RESPONSE_SCHEMA) as unknown as Record<string, unknown>,
      };
      this.profiles.set(key, p);
    }
    return p;
  }

  knobs(): Knobs {
    return getKnobs(this.db, knobDefaults(this.cfg));
  }

  start(): void {
    const n = recoverOrphans(this.db, this.id, this.cfg.maxAttempts) + recoverExpired(this.db, this.cfg.maxAttempts);
    if (n) log.warn("worker.recovered_jobs", { n });
    this.beat();
    this.timers.push(setInterval(() => this.beat(), 5_000));
    this.timers.push(setInterval(() => recoverExpired(this.db, this.cfg.maxAttempts), 10_000));
    this.timers.push(setInterval(() => prune(this.db, this.cfg.retainDays * 86_400_000), 10 * 60_000));
    if (this.cfg.opsIntervalS > 0) {
      this.timers.push(setInterval(() => this.scheduleOps(), this.cfg.opsIntervalS * 1000));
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
      ...this.stats,
    });
  }

  scheduleOps(): void {
    const pending = this.db.prepare("SELECT 1 FROM jobs WHERE kind = 'ops' AND state IN ('queued','running')").get();
    if (pending) return;
    enqueue(this.db, { kind: "ops", priority: 0, client: "ops", route: "ops", request: { at: new Date().toISOString() } });
    this.poke();
  }

  poke(): void {
    this.wake?.();
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      const knobs = this.knobs();
      const spares = this.cfg.spares < 0 ? Math.ceil(knobs.concurrency / 2) : this.cfg.spares;
      this.engine.setSpares(this.profileFor("http", null), spares);
      for (const r of this.app.routes) if (r.spares) this.engine.setSpares(this.profileFor("http", r), r.spares);

      while (!this.stopping && this.running.size < knobs.concurrency) {
        let job: JobRow | null;
        try {
          job = claim(this.db, this.id, this.cfg.leaseMs);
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
    const tx = this.store.txn(job.kind === "ops");
    let route: RouteConfig | null = null;
    let profile: Profile;
    let message: string;
    let req: NormalizedRequest | null = null;
    let sealed: SealedMap | undefined;

    if (job.kind === "http") {
      const { access, ...request } = JSON.parse(job.request) as NormalizedRequest & { access?: unknown };
      req = request;
      route = matchRoute(this.app, req.method, req.path);
      profile = this.profileFor("http", route);
      try {
        sealed = job.sealed ? (JSON.parse(job.sealed) as SealedMap) : undefined;
      } catch {
        /* treated as none */
      }
      message = httpUserMessage(req, access, sealed);
    } else {
      profile = this.profileFor("ops", null);
      message = opsUserMessage(metrics(this.db, 300), knobs, new Date().toISOString());
    }

    const trace = new Trace(this.db, job.id, job.trace);
    trace.add({ kind: "attempt", n: job.attempts, queued_ms: Math.max(0, (job.started_at ?? t0) - job.created_at) });
    const ctx = { db: this.db, cfg: this.cfg, app: this.app, job, tx, knobDefaults: knobDefaults(this.cfg), trace, traffic: this.traffic, sealed };
    let stats: RunStats | null = null;
    try {
      // The deadline is enforced here, not trusted to the engine: a hung run
      // releases its slot on time even if the engine ignores the signal.
      const deadline = new Promise<never>((_, reject) =>
        abort.signal.addEventListener("abort", () => reject(new EngineError("timed out", false)), { once: true }),
      );
      const maxTurns = Math.min(profile.maxTurns, route?.max_turns ?? profile.maxTurns);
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

      const response = sanitizeResponse(res.output);
      if (response.status < 500) {
        const writes = tx.pendingWrites();
        const conflict = tx.commit();
        if (conflict) {
          // Someone changed what this run read. Re-run it against fresh state.
          trace.add({ kind: "conflict", key: conflict });
          this.stats.requeued++;
          const r = requeue(this.db, job.id, `write conflict on ${conflict}`, this.cfg.maxAttempts + 1);
          log.warn("job.conflict", { job: job.id, key: conflict, now: r });
          return;
        }
        if (writes.length) trace.add({ kind: "commit", writes });
      }
      traceResult(response.status);
      if (req && (req.method === "GET" || req.method === "HEAD") && response.cache === "public") {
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
      });
    } catch (e) {
      const err = e as EngineError & { stats?: RunStats };
      stats = err.stats ?? stats;
      if (this.stopping && abort.signal.aborted) {
        requeue(this.db, job.id, "worker shutting down", this.cfg.maxAttempts + 1);
        return;
      }
      const timedOut = abort.signal.aborted;
      if (!timedOut && err.retryable && job.attempts < this.cfg.maxAttempts) {
        trace.add({ kind: "retry", reason: err.message });
        this.stats.requeued++;
        requeue(this.db, job.id, err.message, this.cfg.maxAttempts);
        log.warn("job.retry", { job: job.id, error: err.message });
        return;
      }
      this.stats.failed++;
      trace.add({ kind: "error", message: timedOut ? "timed out" : (err.message ?? String(e)) });
      if (err.auth) {
        if (Date.now() - this.stats.auth_failed_at > 60_000) {
          log.error("model.auth_failed", {
            error: err.message,
            fix: "Claude Code has no working credentials. Set ANTHROPIC_API_KEY in /etc/intelligent-app/env (or CLAUDE_CODE_USE_BEDROCK=1 + AWS_REGION with an instance role), then: sudo systemctl restart ia-worker",
          });
        }
        this.stats.auth_failed_at = Date.now();
      }
      const response = timedOut
        ? errorResponse(504, "This took too long. Please try again.")
        : errorResponse(502, "Something went wrong handling this request.");
      fail(this.db, job.id, err.message ?? String(e), response, stats);
      event(this.db, "error", "job.failed", { job: job.id, route: job.route, error: err.message });
      log.error("job.failed", { job: job.id, route: job.route, error: err.message, ms: Date.now() - t0 });
    } finally {
      clearTimeout(timer);
    }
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

export function makeEngine(cfg: Config): Engine {
  return cfg.engine === "mock" ? new MockEngine() : new ClaudeEngine(cfg);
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
