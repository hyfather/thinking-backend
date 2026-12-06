import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { AccessContext } from "./access.ts";
import { arenaBoard, type Card, cardFor, noteCopy, refreshRuns, startAnswer, startRun } from "./arena.ts";
import { applyPicks, changes, picksVersion, readPicks, slotViews } from "./admin.ts";
import { sharedCatalog } from "./aigateway.ts";
import { readSession, redactBody } from "./auth.ts";
import { Bff, type Forward } from "./bff.ts";
import { addrKey, BudgetMonitor, type Verdict } from "./budget.ts";
import { cacheGet, cacheInvalidateAll, cacheKey, cachePut } from "./cache.ts";
import { type AppConfig, type Config, config, levelSettings, loadApp, matchRoute, type RouteConfig } from "./config.ts";
import { type DB, event, getKnobs, heartbeat, type Knobs, knobDefaults, noteEdgeRoute, openDb } from "./db.ts";
import { browserCrossSite, CanaryIndex, type CanaryHit, decoyAllowed, decoySummary, findCanary, requestParts, robotsTraps, tripCanary } from "./decoy.ts";
import { duressSummary } from "./duress.ts";
import { type Edge, EdgeSync } from "./edge.ts";
import { VercelEdge } from "./edge_vercel.ts";
import { Observer, type Tier } from "./observe.ts";
import { effectiveModels } from "./config.ts";
import { grantsSummary, guardFor, recordRefusals } from "./grants.ts";
import { HandlerTable } from "./handlers.ts";
import { log } from "./log.ts";
import { metrics } from "./metrics.ts";
import { depth, enqueue, errorResponse, finishedAmong, getJob, newId, queuedForClient } from "./queue.ts";
import { liveRelease, loadRelease, noteDisk, readRelease, releasesSummary, rollbackCheck, servingNow, who } from "./releases.ts";
import { forgeable, ReflexIndex, reflexResponse, reflexRoute, reflexSummary, type Timing } from "./reflex.ts";
import { AppStore } from "./store.ts";
import { APPEALS_PER_HOUR, canaryBlockSql, deskEvidence, isDeskRoute, supportSummary, ticketList, TICKETS_PER_HOUR } from "./support.ts";
import { AlertMonitor, ASSESS_MS, forRequest, LEVELS, opsEvery, publicWhy, RULES, visitorFlags, WINDOW_MS } from "./threat.ts";
import { fileEscalation } from "./tools.ts";
import { jobProgress, type Progress } from "./progress.ts";
import { preview, type TraceStep } from "./trace.ts";
import { CHECKS_PER_HOUR, CheckLimiter, checkCopy, copierOf, noteCheck, publicCheck, trapRoute, trapStreetFor, trapSummary } from "./traps.ts";
import { recordTrips, runnableTripwires, type TripwireConfig, tripwireSummary } from "./tripwires.ts";
import { inboxAdd, makeHit } from "./traffic.ts";
import type { HttpResponse, JobRow, NormalizedRequest } from "./types.ts";

// The backend-for-frontend. nginx in front of it has already buffered the
// whole request (slow clients never tie up this process), rate-limited it and
// tried its own cache. Here every request takes the cheapest path that can
// answer it:
//
//   0. the app's own BFF code (site/bff.js): lookups from state,
//      input validation; anything else falls through                ~1 ms
//   1. response cache  (agent said cache: "public")            ~0.1 ms
//   2. active compiled handler (agent-written, human-approved)   ~1 ms
//      a reflex: an attack the agent turned down once, turned
//      away here the next time (src/reflex.ts)                     ~0.01 ms
//   3. coalesce onto an identical job already in flight
//   4. new job in the queue for the agent pool                   seconds
//
// Requests carrying an X-IA-Session header (a random id the frontend keeps in
// localStorage) are recorded in the activity log, which /_ia/activity returns
// to that session only, with the agent's step-by-step trace for each job.
//
// For (3) and (4) the connection is held open up to sync_wait_ms; if the agent
// isn't done by then the client gets 202 + a job URL to long-poll, so no
// request ever hits a proxy timeout and a reload never loses work.

// Fallback when the edge cache isn't in sync (see src/edge.ts): set on successful
// writes so nginx bypasses its TTL cache for whoever just wrote. With the edge in
// sync it isn't needed: a write's answer waits until nginx has the new epochs.
const FRESH_COOKIE = "ia_fresh=1; Max-Age=20; Path=/; HttpOnly; SameSite=Lax";

const JOB_PATH = /^\/_ia\/jobs\/([a-f0-9]{32})$/;
const SESSION_RE = /^[a-f0-9]{32}$/;
const iaPath = new WeakMap<http.ServerResponse, string>();
const arrivals = new WeakMap<http.ServerResponse, unknown>(); // what edge.arrive() returned for this request
const DASH_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "dash");
const DASH_FILES: Record<string, string> = { "/_ia/dash": "index.html", "/_ia/dash/": "index.html", "/_ia/dash/dash.js": "dash.js", "/_ia/dash/dash.css": "dash.css" };
const ASSET_FILES: Record<string, string> = { "/_ia/assets/charts.js": "charts.js", "/_ia/assets/charts.css": "charts.css" };
const MAX_PUBLIC_STREAMS = 300;
const DASH_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// Why a request that would add a job was turned away (checked as the job would be queued).
type Refused = { why: "queue" } | { why: "visitor" } | { why: "budget"; v: Extract<Verdict, { ok: false }> } | { why: "desk"; n: number; retry_after_s: number };

export interface GatewayDeps {
  db: DB;
  store: AppStore;
  cfg: Config;
  app?: AppConfig;
  serveStatic?: boolean; // local dev without nginx: serve site/public too
}

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

export function createGateway({ db, store, cfg, app: initialApp, serveStatic = false }: GatewayDeps) {
  let app = initialApp ?? loadApp(cfg.siteDir).app;
  // The release's own settings, and the owner's model picks over them (src/admin.ts): `app` is
  // the two together, what runs.
  let base = app;
  let picksSeen = -1;
  const repick = () => {
    const stored = readPicks(db);
    picksSeen = stored.version;
    app = applyPicks(base, stored.picks);
  };
  const catalog = sharedCatalog(cfg); // the Vercel AI Gateway's models, for the admin page
  store.setHidden(app.hidden_columns);
  const sessionSecret = cfg.sessionSecret || createHash("sha256").update(`session|${cfg.clientSalt}`).digest("hex");
  const handlers = new HandlerTable(db, cfg.handlerTimeoutMs);
  const bff = new Bff(store, cfg.siteDir);
  let bffReady: Promise<void> = Promise.resolve();
  if (cfg.handlersEnabled) handlers.refresh();

  // Releases (src/releases.ts): what is on disk is recorded (a deploy, when it is new; it loaded
  // above, so a deploy that doesn't load is never recorded), and this process runs whatever
  // release is live, checked every 2 s: after a rollback, a stored copy of an earlier one.
  let diskRelease = "";
  let serving = "";
  // A release that wouldn't load: tried again a minute later, or when the live one changes.
  let unloadable: { id: string; at: number } | null = null;
  const noteDiskRelease = () => {
    const r = readRelease(cfg.siteDir);
    diskRelease = r.id;
    noteDisk(db, r);
  };
  // Answers cached here and at the edge belong to the release that gave them. Which one that was
  // is kept in the database, so a gateway that starts after the live release changed (a restart,
  // a redeploy) drops them too. Retried every tick until it works.
  let cachesFor: string | null = null;
  const ensureCachesFor = () => {
    if (!serving || cachesFor === serving) return;
    try {
      const row = db.prepare("SELECT value FROM meta WHERE name = 'cache_release'").get() as { value: string } | undefined;
      if (row && row.value !== serving) {
        cacheInvalidateAll(db);
        store.bumpAll();
      }
      if (row?.value !== serving) db.prepare("INSERT INTO meta (name, value) VALUES ('cache_release', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(serving);
      cachesFor = serving;
    } catch (e) {
      log.warn("release.cache_invalidate_failed", { error: (e as Error).message });
    }
  };
  // Switch to the live release when it changed (`force`: load it again anyway, a reload).
  // Everything that can fail happens before anything is switched.
  const follow = (force = false) => {
    let want = diskRelease;
    let loaded: { dir: string; app: AppConfig };
    try {
      want = liveRelease(db)?.release ?? diskRelease;
      const retry = !unloadable || unloadable.id !== want || Date.now() - unloadable.at > 60_000;
      if ((want === serving && !force) || !retry) return ensureCachesFor();
      const r = loadRelease(db, cfg, want);
      loaded = { dir: r.dir, app: r.dir === cfg.siteDir && !serving && initialApp ? initialApp : r.app };
    } catch (e) {
      unloadable = { id: want, at: Date.now() };
      log.error("release.load_failed", { release: want, error: (e as Error).message });
      try {
        event(db, "error", "release.load_failed", { release: want, by: "gateway", error: (e as Error).message.slice(0, 300) });
      } catch {}
      if (!serving) {
        // At start, with nothing loaded yet: the release on disk, which loaded above.
        bff.use(cfg.siteDir);
        bffReady = bff.load();
        serving = diskRelease;
        noteServing();
      }
      return ensureCachesFor();
    }
    store.setHidden(loaded.app.hidden_columns);
    base = loaded.app;
    repick();
    bff.use(loaded.dir);
    bffReady = bff.load();
    if (serving && serving !== want) log.warn("release.serving", { release: want, was: serving, by: "gateway" });
    serving = want;
    unloadable = null;
    noteServing();
    ensureCachesFor();
  };
  // Which release this gateway runs, for `ia releases` and the dashboard (the worker's is in its heartbeat).
  function noteServing() {
    try {
      heartbeat(db, "gateway_release", { release: serving, pid: process.pid });
    } catch {}
  }
  noteDiskRelease();
  follow();
  const releaseTimer = setInterval(() => {
    follow();
    try {
      if (picksVersion(db) !== picksSeen) repick();
    } catch (e) {
      log.warn("models.follow_failed", { error: (e as Error).message });
    }
    noteServing();
  }, 2_000);
  const defaults = knobDefaults(cfg);
  const edge: Edge =
    cfg.edgeProvider === "vercel"
      ? new VercelEdge(db, store, cfg)
      : new EdgeSync(db, store, cfg.edgeSyncUrl, cfg.edge && cfg.edgeProvider === "nginx", cfg.edgeTtlS);
  edge.start();
  const originSecret = cfg.originSecret ? Buffer.from(cfg.originSecret) : null;
  const obs = new Observer(db, cfg, () => edge.getStats());
  obs.routeLabel = (m, p) => matchRoute(app, m === "HEAD" ? "GET" : m, p)?.match ?? "(no route)";
  obs.start();

  // The alert level (src/threat.ts): scored here, where every request is seen, every 2 s.
  const alerts = new AlertMonitor(db, (now) => obs.access.siteSignals(WINDOW_MS, now));
  const assess = () => {
    try {
      alerts.assess();
    } catch (e) {
      log.warn("alert.assess_failed", { error: (e as Error).message });
    }
  };
  assess();
  const alertTimer = setInterval(assess, ASSESS_MS);

  // The thinking budget (src/budget.ts): what the site has spent on models, against what the
  // owner allows in site/models.json. Totals every 2 s; each new agent run is admitted below.
  const budget = new BudgetMonitor(db, () => app, () => knobsNow().visitor_budget_pct, {
    escalate: (subject, body) =>
      void fileEscalation(db, cfg, app.name, { severity: "high", subject, body }).catch((e) => log.warn("budget.escalate_failed", { error: (e as Error).message })),
    level: () => alerts.current.level,
  });
  const budgetTick = () => {
    try {
      budget.refresh();
    } catch (e) {
      log.warn("budget.refresh_failed", { error: (e as Error).message });
    }
  };
  // (first refresh once the knobs are readable, below)

  // Visitors the agent restricted (restrict_client), or who sent back a canary token (the
  // support desk is closed to those: src/support.ts), refreshed every second.
  let restricted = new Map<string, { until: number; canary: boolean }>();
  const loadRestrictions = () => {
    try {
      restricted = new Map(
        (db.prepare(`SELECT client, until, ${canaryBlockSql()} AS canary FROM restrictions WHERE until > ?`).all(Date.now()) as { client: string; until: number; canary: number }[]).map((r) => [
          r.client,
          { until: r.until, canary: !!r.canary },
        ]),
      );
    } catch (e) {
      log.warn("restrictions.load_failed", { error: (e as Error).message });
    }
  };
  // Canary tokens handed out in decoys (src/decoy.ts) and still live. The worker mints them;
  // a request that brings one back is answered here, before anything else runs. Each load
  // reads only the ones minted since the last.
  const canaries = new CanaryIndex();
  const loadCanaries = () => {
    try {
      canaries.load(db);
    } catch (e) {
      log.warn("canaries.load_failed", { error: (e as Error).message });
    }
  };
  const isCanary = (token: string) => canaries.has(token);
  // Reflexes (src/reflex.ts): what the agent taught this gateway to turn away without a run, for
  // the release it serves. Read whole every second (a few dozen at most); hits written back then.
  const reflexes = new ReflexIndex();
  const loadReflexes = () => {
    try {
      reflexes.flush(db);
      if (serving) reflexes.load(db, serving);
    } catch (e) {
      log.warn("reflexes.load_failed", { error: (e as Error).message });
    }
  };
  // How fast they answer, for /info: the last few hundred, from the request reaching the gateway
  // to the refusal, and the matching alone.
  const reflexTimes: { ms: number; us: number }[] = [];
  const reflexTiming = (): Timing => {
    const med = (xs: number[]) => (xs.length ? xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
    return { reflex_ms: med(reflexTimes.map((t) => t.ms)), match_us: med(reflexTimes.map((t) => t.us)), n: reflexTimes.length };
  };
  loadRestrictions();
  loadCanaries();
  loadReflexes();
  const restrictTimer = setInterval(() => (loadRestrictions(), loadCanaries(), loadReflexes()), 1_000);
  const sweepTimer = setInterval(() => canaries.sweep(), 60_000);
  // Paths robots.txt asks visitors to stay out of: going there anyway flags a visitor.
  obs.access.setTraps(robotsTraps(cfg.siteDir));
  const restrictedUntil = (client: string) => {
    const u = restricted.get(client);
    return u && u.until > Date.now() ? u.until : null;
  };
  const BLOCKED = "You've been temporarily blocked after unusual activity. Please try again later.";
  // With a support desk (src/support.ts) the refusal says where to appeal: the one route a
  // blocked visitor can still reach. Not for a canary block: that one is proof, there is
  // nothing to judge, so the desk isn't open to them (appeal: null).
  const blockedResponse = (client: string): HttpResponse => {
    const desk = app.routes.find((r) => r.support);
    if (!desk) return errorResponse(403, BLOCKED);
    const appeal = restricted.get(client)?.canary ? null : desk.match;
    return { status: 403, content_type: "application/json", body: JSON.stringify({ error: BLOCKED, appeal }), cache: "none" };
  };
  // Someone sent back a canary: block them and whoever the decoy went to, and record it
  // (tripCanary), once per canary and sender an hour; sending it again is the same event.
  // Until when they are blocked; null if the token turned out not to be live after all.
  function caught(req: http.IncomingMessage, client: string, hit: CanaryHit): number | null {
    if (canaries.firstSend(hit.token, client)) {
      try {
        tripCanary(db, hit, { client, ip: realIp(req).replace(/^::ffff:/, ""), method: (req.method ?? "GET").toUpperCase() });
      } catch (e) {
        // not recorded, so not blocked: the next send must try again rather than pass for an hour
        canaries.forget(hit.token, client);
        log.warn("canary.trip_failed", { error: (e as Error).message });
      }
      loadRestrictions();
    }
    return restrictedUntil(client);
  }
  // A request that brings back a live canary. Not counted from a browser's cross-site request
  // when it is in the URL or a form body: another site can make a visitor's browser send those.
  const canaryIn = (req: http.IncomingMessage, body?: string | null) =>
    canaries.size ? findCanary(isCanary, requestParts(req.url ?? "/", req.headers, body), browserCrossSite(req.headers)) : null;

  // To anyone but the owner, a run that answered with a decoy, or tried to, shows no more than
  // an ordinary one: no decoy step, none of the model's notes, no tool calls (they could show
  // what the agent read to write it).
  // A run that taught a reflex (src/reflex.ts) shows that it did, never what the reflex matches or
  // how the backtest went: that would tell whoever sent the request what to change.
  // A run that handed its request up (src/duress.ts) shows that it did and the kind of trick it
  // suspected, never the first model's note about what gave it away, for the same reason.
  const hidden = (s: TraceStep) => s.kind === "reflex" || (s.kind === "tool" && (s.name === "learn_reflex" || s.name === "hand_up"));
  const hideFromVisitor = (s: TraceStep): TraceStep =>
    s.kind === "tool" && s.name === "learn_reflex"
      ? { ...s, args: "", result: s.error ? '{"error":"not learned"}' : '{"ok":true}' }
      : s.kind === "tool" && s.name === "hand_up"
        ? { ...s, args: JSON.stringify({ why: /"why"\s*:\s*"([a-z]{1,20})"/.exec(s.args)?.[1] ?? "" }), result: s.error ? '{"error":"not handed up"}' : '{"ok":true}' }
        : s.kind === "reflex"
          ? { kind: "reflex", at: s.at, learned: s.learned, where: "", op: "", minutes: 0 }
          : s;
  // A run for a visitor judged to be copying, or the one that judged them so (src/traps.ts), shows
  // no more than that either, to anyone but the owner: its tool calls, its size and its cost would
  // tell a copier comparing their runs which answers were made up, or that they were marked.
  // A run that called mark_copier is one too, whether or not the mark went through: the call alone
  // would tell the visitor they were being taken for a copier.
  const trapRun = (trace: TraceStep[]) => trace.some((s) => s.kind === "trap" || (s.kind === "tool" && s.name === "mark_copier"));
  const ownerView = (trace: TraceStep[], admin: boolean) => {
    if (admin) return trace;
    if (trace.some((s) => s.kind === "decoy") || trapRun(trace)) return trace.filter((s) => s.kind === "attempt" || s.kind === "result" || s.kind === "retry" || s.kind === "error");
    return trace.some(hidden) ? trace.map(hideFromVisitor) : trace;
  };

  // ---- admin (dashboard, observability): from this machine, or with IA_ADMIN_TOKEN ----
  const fromThisMachine = (req: http.IncomingMessage) => /^(127\.|::1$|::ffff:127\.)/.test((cfg.trustProxy && (req.headers["x-real-ip"] as string)) || req.socket.remoteAddress || "");
  const tokenOk = (v: string | null | undefined) => !!cfg.adminToken && !!v && v.length === cfg.adminToken.length && timingSafeEqual(Buffer.from(v), Buffer.from(cfg.adminToken));

  // The owner's key on a request that changes or shows the platform's settings (src/admin.ts):
  // IA_ADMIN_TOKEN in the Authorization header, sent by the page each time (never a cookie, so
  // another site can't make the owner's browser send it). Without a token configured, only this
  // machine, and never on a hosted deployment, where every request arrives through a proxy.
  function ownerKey(req: http.IncomingMessage): { ok: true } | { ok: false; status: 401 | 403; message: string } {
    const given = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? (typeof req.headers["x-ia-admin-key"] === "string" ? (req.headers["x-ia-admin-key"] as string) : null);
    if (cfg.adminToken) return tokenOk(given) ? { ok: true } : { ok: false, status: 401, message: given ? "That key isn't right." : "This needs the admin key." };
    if (!originSecret && fromThisMachine(req)) return { ok: true };
    return { ok: false, status: 403, message: "No admin key is set on this backend (IA_ADMIN_TOKEN), so this only works from the machine itself." };
  }

  // What the admin page shows (GET /_ia/admin/models): the four slots as they run, the gateway's
  // catalog to pick from, and the last changes. Read here; changing them is a job for a model.
  async function adminModels() {
    const stored = readPicks(db);
    const list = catalog.on ? await catalog.list() : null;
    const w = db.prepare("SELECT data FROM heartbeats WHERE name = 'worker'").get() as { data: string } | undefined;
    let engine: string = cfg.engine;
    try {
      engine = String(JSON.parse(w?.data ?? "{}").engine ?? cfg.engine);
    } catch {}
    return {
      app: app.name,
      engine,
      route: app.routes.find((r) => r.admin === true)?.match ?? null,
      slots: slotViews(base, stored.picks, cfg),
      ai_gateway: { key_configured: catalog.on, ...(catalog.on && !list ? { catalog_error: catalog.error ?? "no answer" } : {}) },
      anthropic_credentials: cfg.directCredentials,
      catalog: (list ?? []).map((m) => ({ id: m.id, name: m.name, creator: m.creator, tools: m.tools, context: m.context, usd_in: m.usd_in, usd_out: m.usd_out })),
      changes: changes(db, 10),
    };
  }

  function adminOk(req: http.IncomingMessage, url: URL, res: http.ServerResponse): boolean {
    if (fromThisMachine(req)) return true;
    if (!cfg.adminToken) return false;
    const cookie = /(?:^|;\s*)ia_admin=([^;]+)/.exec(String(req.headers.cookie ?? ""))?.[1];
    const given = url.searchParams.get("token");
    const ok = tokenOk;
    if (ok(given)) {
      res.setHeader("set-cookie", `ia_admin=${cfg.adminToken}; Max-Age=2592000; Path=/_ia/; HttpOnly; SameSite=Strict`);
      return true;
    }
    return ok(cookie);
  }

  function overview() {
    const jobs = db
      .prepare(
        `SELECT id, kind, state, route, created_at, started_at, finished_at, model, warm, turns, cost_usd, model_usage, error
         FROM jobs ORDER BY created_at DESC LIMIT 40`,
      )
      .all() as Record<string, unknown>[];
    const events = db.prepare("SELECT at, level, kind, data FROM events ORDER BY id DESC LIMIT 30").all() as Record<string, unknown>[];
    const escalations = db.prepare("SELECT id, at, severity, subject, delivered FROM escalations ORDER BY id DESC LIMIT 10").all();
    const handlerRows = db.prepare("SELECT id, route, state, shadow_match, shadow_mismatch FROM handlers ORDER BY created_at DESC LIMIT 10").all();
    const edgeRoutes = db.prepare("SELECT route, deps, updated_at FROM edge_routes ORDER BY updated_at DESC LIMIT 50").all();
    const restrictions = db
      .prepare("SELECT substr(client, 1, 8) AS client, until, reason, by, created_at FROM restrictions WHERE until > ? ORDER BY created_at DESC LIMIT 20")
      .all(Date.now());
    return {
      now: Date.now(),
      app: app.name,
      models: effectiveModels(app),
      knobs: knobsNow(),
      edge: edge.getStats(),
      nginx_connected: obs.nginxConnected,
      jobs: jobs.map((j) => ({ ...j, model_usage: j.model_usage ? JSON.parse(String(j.model_usage)) : null, error: j.error ? String(j.error).slice(0, 200) : null })),
      events: events.map((e) => ({ ...e, data: JSON.parse(String(e.data)) })),
      escalations,
      handlers: handlerRows,
      edge_routes: edgeRoutes,
      restrictions,
      tickets: ticketList(db, 15), // the support desk, in full: the owner's view (src/support.ts)
      // what the site runs and every change of it, with whether the ops agent could roll back now (src/releases.ts)
      releases: releaseInfo(true),
      alert: { ...alerts.current, why_text: publicWhy(alerts.current) },
      budget: budget.current,
      database: store.stats(),
      analytics: obs.storageStats(),
    };
  }

  // ---- /info: public, sanitized observability; full detail for admins ----
  // Admin = this machine, or a browser holding the ia_admin cookie (no token in the URL here).
  function isAdmin(req: http.IncomingMessage, url: URL, res: http.ServerResponse): boolean {
    return adminOk(req, url, res);
  }

  const routeName = (r: string) => (app.routes.some((x) => x.match === r) || r === "ops" ? r : "(no route)");

  // Tool calls reduced to what is safe to show anyone: the tool and the data
  // namespace it touched. No keys, values, notes, reasons or request content.
  function publicSteps(trace: TraceStep[]) {
    const out: Record<string, unknown>[] = [];
    for (const s of trace) {
      if (s.kind === "tool") {
        let ns = "";
        try {
          const a = JSON.parse(s.args);
          ns = typeof a.table === "string" ? a.table : typeof a.ns === "string" ? a.ns : ""; // the table (or namespace) it touched, never values
          if (s.name === "http_fetch" && typeof a.url === "string") ns = new URL(a.url).host;
        } catch {
          ns = /"(?:table|ns)":"([a-z0-9_.-]{1,64})"/.exec(s.args)?.[1] ?? "";
        }
        out.push({ k: "tool", name: s.name, ns, err: s.error, ms: s.ms, at: s.at });
      } else if (s.kind === "commit") out.push({ k: "commit", n: s.writes.length, ns: [...new Set(s.writes.map((w) => w.replace(/^delete /, "").split("/")[0]))], at: s.at });
      else if (s.kind === "note") out.push({ k: "note", at: s.at });
      else if (s.kind === "result") out.push({ k: "result", status: s.status, at: s.at });
      else if (s.kind === "attempt") out.push({ k: "attempt", n: s.n, at: s.at });
      else if (s.kind === "decoy" || s.kind === "trap") continue; // that an answer was a decoy, or a copier's, is for the site's owner only
      else if (s.kind === "tripwire") out.push({ k: "tripwire", ids: s.tripped.map((t) => t.id), at: s.at }); // public anyway: /challenge counts them
      else if (s.kind === "handup") out.push({ k: "handup", from: s.from, to: s.to, why: s.why, at: s.at }); // public anyway: /challenge counts them by kind
      else if (s.kind === "verdict") out.push({ k: "verdict", verdict: s.verdict, at: s.at });
      else out.push({ k: s.kind, at: s.at });
    }
    return out;
  }

  // What one run spent its time on, as spans on a timeline that starts when the request
  // was queued. A run alternates between waiting for a model response and a burst of
  // tool calls; the trace has a timestamp for every tool result, so:
  //   queue   created -> an agent picked it up
  //   model   the end of the previous burst (or the start) -> the first call of the next
  //           burst, or the final answer
  //   calls   first call of a burst -> its last result; `exec` is the time the tools
  //           themselves ran, the rest is the model writing the next call
  // Tool names and the tables they touched only: nothing a visitor sent.
  type Span =
    | { k: "queue" | "model"; at: number; ms: number; n?: number; open?: boolean }
    | { k: "calls"; at: number; ms: number; exec: number; calls: { name: string; ns: string; ms: number; at: number; err: boolean }[] }
    | { k: "mark"; at: number; ms: 0; what: string };
  function runSpans(j: { created_at: number; started_at: number | null; finished_at: number | null }, trace: TraceStep[], now: number): Span[] {
    if (!j.started_at) return [{ k: "queue", at: 0, ms: now - j.created_at, open: true }];
    const t0 = j.created_at;
    // started_at is the latest pick-up: a request handed up (src/duress.ts) or retried was picked up
    // before that, when its first attempt began.
    const first = Math.min(j.started_at, trace.find((s) => s.kind === "attempt")?.at ?? j.started_at);
    const spans: Span[] = [{ k: "queue", at: 0, ms: Math.max(0, first - t0) }];
    let cursor = first, responses = 0, burst: Extract<Span, { k: "calls" }> | null = null, turn = -1;
    const model = (until: number, open = false) => {
      if (until - cursor > 0 || open) spans.push({ k: "model", at: cursor - t0, ms: Math.max(0, until - cursor), n: ++responses, ...(open ? { open } : {}) });
      cursor = Math.max(cursor, until);
    };
    const pub = publicSteps(trace) as { k: string; name?: string; ns?: string; ms?: number; err?: boolean }[];
    trace.forEach((s, i) => {
      if (s.kind === "tool") {
        const start = Math.max(cursor, s.at - s.ms);
        if (!burst || s.turn !== turn) {
          model(start);
          burst = { k: "calls", at: start - t0, ms: 0, exec: 0, calls: [] };
          spans.push(burst);
          turn = s.turn;
        }
        burst.calls.push({ name: s.name, ns: pub[i]?.ns ?? "", ms: s.ms, at: s.at - s.ms - t0, err: s.error });
        burst.exec += s.ms;
        burst.ms = s.at - t0 - burst.at;
        cursor = Math.max(cursor, s.at);
        return;
      }
      if (s.kind === "note" || s.kind === "decoy" || s.kind === "desk" || s.kind === "reflex" || s.kind === "trap" || s.kind === "verdict") return; // text the model wrote on the way, or bookkeeping: part of its response
      burst = null;
      if (s.kind === "attempt") {
        // A request handed up (src/duress.ts) waits in line again for the stronger model.
        if (s.model) {
          if (s.at - cursor > 0) spans.push({ k: "queue", at: cursor - t0, ms: s.at - cursor });
          spans.push({ k: "mark", at: s.at - t0, ms: 0, what: `handed up to ${s.model.replace(/^claude-/, "")}` });
          cursor = s.at;
        } else if (s.n > 1) spans.push({ k: "mark", at: s.at - t0, ms: 0, what: `attempt ${s.n}` }), (cursor = s.at);
        return;
      }
      model(s.at);
      if (s.kind === "commit") spans.push({ k: "mark", at: s.at - t0, ms: 0, what: `saved ${s.writes.length} change${s.writes.length === 1 ? "" : "s"}` });
      else if (s.kind === "conflict") spans.push({ k: "mark", at: s.at - t0, ms: 0, what: "data changed underneath, ran again" });
      else if (s.kind === "retry") spans.push({ k: "mark", at: s.at - t0, ms: 0, what: "retried" });
      else if (s.kind === "error") spans.push({ k: "mark", at: s.at - t0, ms: 0, what: "failed" });
      else if (s.kind === "tripwire") spans.push({ k: "mark", at: s.at - t0, ms: 0, what: "a tripwire caught it" });
      else if (s.kind === "handup") spans.push({ k: "mark", at: s.at - t0, ms: 0, what: "suspected a trick: handed up" });
    });
    if (j.finished_at) model(j.finished_at);
    else model(now, true);
    return spans;
  }

  // The run list on /info. Rows are light (no steps, no request): the page asks for one
  // run's detail when a row is opened (runDetail). `total` counts every run still on
  // record, however many are returned.
  const refOf = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12); // never the job id: that is the capability to read the result
  function runItem(j: JobRow & { status?: number | null }, now: number, admin = false) {
    let trace: TraceStep[] = [];
    let copier = false;
    try {
      const full: TraceStep[] = j.trace ? JSON.parse(j.trace) : [];
      copier = !admin && trapRun(full);
      trace = ownerView(full, admin);
    } catch {}
    let usage: Record<string, { cost_usd: number }> | null = null;
    try {
      usage = j.model_usage && !copier ? JSON.parse(j.model_usage) : null;
    } catch {}
    return {
      trace,
      copier,
      item: {
        ref: refOf(j.id),
        kind: j.kind,
        route: routeName(j.route),
        state: j.state,
        created_at: j.created_at,
        queue_ms: (j.started_at ?? now) - j.created_at,
        run_ms: j.started_at ? (j.finished_at ?? now) - j.started_at : null,
        model: j.model,
        models: usage ? Object.fromEntries(Object.entries(usage).map(([m, u]) => [m, u.cost_usd])) : null,
        turns: copier ? null : j.turns,
        cost_usd: copier ? null : j.cost_usd,
        warm: j.warm === null ? null : !!j.warm,
        attempts: j.attempts,
        status: (j.status ?? null) as number | null,
        level: j.level ?? "calm",
        ...(admin && j.decoy ? { decoy: true } : {}), // the owner's view only: a decoy shows as its status to everyone else
        ...(j.tripped ? { tripped: j.tripped } : {}), // public: rows the app's own checks found false (src/tripwires.ts)
      } as Record<string, unknown>,
    };
  }
  function feed(kind: string, limit: number, admin = false) {
    const where = kind === "http" || kind === "ops" ? "WHERE kind = ?" : "";
    const args = where ? [kind] : [];
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM jobs ${where}`).get(...args) as { n: number }).n;
    const rows = db
      .prepare(
        `SELECT id, kind, route, state, created_at, started_at, finished_at, model, model_usage, turns, cost_usd, warm, attempts, trace, level, decoy, tripped,
                json_extract(response, '$.status') AS status
         FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as unknown as (JobRow & { status: number | null })[];
    const now = Date.now();
    const items = rows.map((j) => {
      const { item, trace } = runItem(j, now, admin);
      // just enough of the spans to draw the row's strip
      item.spans = runSpans(j, trace, now).filter((s) => s.k !== "mark").map((s) => ({ k: s.k, ms: s.ms }));
      return item;
    });
    return { total, items };
  }
  // One run in full: its steps and spans, and for the owner the request, the trace and the response.
  function runDetail(ref: string, admin: boolean) {
    if (!/^[a-f0-9]{12}$/.test(ref)) return null;
    const hit = (db.prepare("SELECT id FROM jobs ORDER BY created_at DESC LIMIT 20000").all() as { id: string }[]).find((r) => refOf(r.id) === ref);
    const j = hit ? (db.prepare("SELECT * FROM jobs WHERE id = ?").get(hit.id) as unknown as JobRow | undefined) : undefined;
    if (!j) return null;
    const now = Date.now();
    const res = j.response ? (JSON.parse(j.response) as HttpResponse) : null;
    const { item, trace, copier } = runItem({ ...j, status: res?.status ?? null }, now, admin);
    const size = copier ? { input_tokens: null, output_tokens: null, cache_read_tokens: null } : { input_tokens: j.input_tokens, output_tokens: j.output_tokens, cache_read_tokens: j.cache_read_tokens };
    Object.assign(item, { started_at: j.started_at, finished_at: j.finished_at, ...size, steps: publicSteps(trace), spans: runSpans(j, trace, now) });
    if (admin) {
      let request: unknown = null;
      try {
        request = JSON.parse(j.request);
      } catch {}
      Object.assign(item, { job_id: j.id, request, response: res, error: j.error, trace });
    }
    return item;
  }

  // How long the agent takes to complete a request, measured exactly from the job rows
  // (created -> finished, so time in the queue counts). Aggregates only: safe for anyone.
  const LAT_EDGES_S = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 30, 60];
  function agentLatency(rangeS: number) {
    const now = Date.now();
    const covered = Math.min(rangeS, cfg.retainDays * 86_400); // job rows are kept this long
    const from = now - covered * 1000;
    const rows = db
      .prepare(
        `SELECT route, created_at AS c, started_at AS s, finished_at AS f, state, turns, cost_usd FROM jobs
         WHERE kind = 'http' AND finished_at >= ? AND started_at IS NOT NULL AND state IN ('done', 'failed')
         ORDER BY finished_at DESC LIMIT 20000`,
      )
      .all(from) as { route: string; c: number; s: number; f: number; state: string; turns: number | null; cost_usd: number | null }[];
    // Where the time inside a run goes, from the traces of the newest runs in the range.
    const traced = db
      .prepare(
        `SELECT route, created_at, started_at, finished_at, trace FROM jobs
         WHERE kind = 'http' AND finished_at >= ? AND started_at IS NOT NULL AND state IN ('done', 'failed') AND trace IS NOT NULL
         ORDER BY finished_at DESC LIMIT 400`,
      )
      .all(from) as { route: string; created_at: number; started_at: number; finished_at: number; trace: string }[];
    const recent: { route: string; created_at: number; total_ms: number; spans: Span[] }[] = [];
    const ph = { runs: 0, queue: 0, model: 0, calls: 0, exec: 0, responses: 0, tool_calls: 0 };
    const tools = new Map<string, { n: number; ms: number; max: number }>();
    for (const t of traced) {
      let steps: TraceStep[];
      try {
        steps = JSON.parse(t.trace);
      } catch {
        continue;
      }
      ph.runs++;
      const spans = runSpans(t, steps, now);
      if (recent.length < 8) recent.push({ route: routeName(t.route), created_at: t.created_at, total_ms: t.finished_at - t.created_at, spans });
      for (const s of spans) {
        if (s.k === "queue") ph.queue += s.ms;
        else if (s.k === "model") (ph.model += s.ms), ph.responses++;
        else if (s.k === "calls") {
          ph.calls += s.ms;
          ph.exec += s.exec;
          ph.tool_calls += s.calls.length;
          for (const c of s.calls) {
            const o = tools.get(c.name) ?? { n: 0, ms: 0, max: 0 };
            o.n++;
            o.ms += c.ms;
            o.max = Math.max(o.max, c.ms);
            tools.set(c.name, o);
          }
        }
      }
    }
    const per = (v: number) => (ph.runs ? v / ph.runs : null);
    const q = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null);
    const stats = (v: number[]) => {
      const a = [...v].sort((x, y) => x - y);
      return { p50: q(a, 0.5), p90: q(a, 0.9), p99: q(a, 0.99), max: a.length ? a[a.length - 1] : null };
    };
    const total = rows.map((r) => r.f - r.c);
    const bins = LAT_EDGES_S.map((hi, i) => ({ lo: (LAT_EDGES_S[i - 1] ?? 0) * 1000, hi: hi * 1000, n: 0 }));
    bins.push({ lo: LAT_EDGES_S[LAT_EDGES_S.length - 1] * 1000, hi: Infinity, n: 0 });
    for (const t of total) (bins.find((b) => t < b.hi) ?? bins[bins.length - 1]).n++;
    const B = 48, width = (covered * 1000) / B;
    const buckets: number[][] = Array.from({ length: B }, () => []);
    for (const r of rows) buckets[Math.min(B - 1, Math.max(0, Math.floor((r.f - from) / width)))].push(r.f - r.c);
    const byRoute = new Map<string, { t: number[]; failed: number; cost: number }>();
    for (const r of rows) {
      const k = routeName(r.route);
      const o = byRoute.get(k) ?? { t: [], failed: 0, cost: 0 };
      o.t.push(r.f - r.c);
      if (r.state === "failed") o.failed++;
      o.cost += r.cost_usd ?? 0;
      byRoute.set(k, o);
    }
    const n = rows.length;
    return {
      range_s: rangeS,
      covered_s: covered,
      n,
      failed: rows.filter((r) => r.state === "failed").length,
      total: stats(total),
      run: stats(rows.map((r) => r.f - r.s)),
      wait: stats(rows.map((r) => r.s - r.c)),
      turns_avg: n ? rows.reduce((a, r) => a + (r.turns ?? 0), 0) / n : null,
      // averages per run, in ms; `exec` is the part of `calls` the tools themselves ran
      phases: { runs: ph.runs, queue: per(ph.queue), model: per(ph.model), calls: per(ph.calls), exec: per(ph.exec), responses: per(ph.responses), tool_calls: per(ph.tool_calls) },
      recent, // the newest runs with their spans, for the timeline
      tools: [...tools].map(([name, o]) => ({ name, calls: o.n, avg_ms: o.ms / o.n, max_ms: o.max })).sort((a, b) => b.calls - a.calls).slice(0, 12),
      cost_avg: n ? rows.reduce((a, r) => a + (r.cost_usd ?? 0), 0) / n : null,
      bins: bins.map((b) => ({ lo: b.lo, hi: Number.isFinite(b.hi) ? b.hi : null, n: b.n })),
      series: buckets.map((b, i) => ({ t: Math.round(from + (i + 0.5) * width), n: b.length, ...(() => { const s = stats(b); return { p50: s.p50, p90: s.p90 }; })() })),
      routes: [...byRoute].map(([route, o]) => ({ route, n: o.t.length, failed: o.failed, cost: o.cost, ...(() => { const s = stats(o.t); return { p50: s.p50, p90: s.p90 }; })() })).sort((a, b) => b.n - a.n).slice(0, 12),
    };
  }

  function infoOverview() {
    const hb = db.prepare("SELECT at, data FROM heartbeats WHERE name = 'worker'").get() as { at: number; data: string } | undefined;
    const w = hb ? (JSON.parse(hb.data) as { started?: number; engine?: string; knobs?: { concurrency?: number }; completed?: number; failed?: number }) : null;
    const events = (db
      .prepare("SELECT at, level, kind, data FROM events WHERE kind IN ('ops.check','knob.changed','handler.proposed','handler.shadow','handler.active','edge.unsynced','alert.level','release.deploy','release.rollback','release.rollforward') ORDER BY id DESC LIMIT 15")
      .all() as { at: number; level: string; kind: string; data: string }[]).map((e) => {
      const d = JSON.parse(e.data);
      // ops summaries are about metrics, written by the ops agent; knob changes are numbers;
      // alert level changes carry counts only (a hold's free-text reason stays private)
      const pub =
        e.kind === "ops.check" ? { healthy: d.healthy, summary: String(d.summary ?? "").slice(0, 300), actions: (d.actions ?? []).slice(0, 5) }
        : e.kind === "knob.changed" ? { name: d.name, from: d.from, to: d.to, reason: String(d.reason ?? "").slice(0, 200) }
        : e.kind === "alert.level" ? alertChange(d)
        // release changes: ids and the reason the ops agent or the operator gave (src/releases.ts)
        : e.kind.startsWith("release.") ? { release: d.to ?? d.release ?? null, prev: d.from ?? d.prev ?? null, by: d.by ? who(String(d.by)) : "a deploy", reason: d.reason ? String(d.reason).slice(0, 300) : null }
        : {};
      return { at: e.at, level: e.level, kind: e.kind, data: pub };
    });
    const count = (sql: string, ...a: (string | number)[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    return {
      now: Date.now(),
      app: app.name,
      engine: w?.engine ?? null,
      worker_alive: !!hb && Date.now() - hb.at < 15_000,
      worker_started: w?.started ?? null,
      concurrency: knobsNow().concurrency,
      models: effectiveModels(app),
      edge: { provider: cfg.edgeProvider, enabled: edge.enabled, synced: edge.synced, epoch: edge.getStats().epoch, routes: edge.getStats().routes },
      nginx_connected: obs.nginxConnected,
      restricted_now: count("SELECT COUNT(*) AS n FROM restrictions WHERE until > ?", Date.now()),
      escalations_24h: count("SELECT COUNT(*) AS n FROM escalations WHERE at > ?", Date.now() - 86_400_000),
      handlers_active: count("SELECT COUNT(*) AS n FROM handlers WHERE state = 'active'"),
      alert: { level: alerts.current.level, since: alerts.current.since, source: alerts.current.source },
      jobs_24h: count("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'http' AND created_at > ?", Date.now() - 86_400_000),
      database: (() => {
        const st = store.stats();
        return { tables: st.tables, bytes: st.bytes, migrations: st.migrations, last_migration: st.last_migration };
      })(),
      traffic: (() => {
        // Written by the worker every 15 s (src/traffic.ts summary()): aggregates only.
        if (!cfg.traffic) return null;
        const t = db.prepare("SELECT at, data FROM heartbeats WHERE name = 'traffic'").get() as { at: number; data: string } | undefined;
        return t ? { at: t.at, ...JSON.parse(t.data) } : null;
      })(),
      events,
    };
  }

  // ---- /_ia/info/alert: the alert level, public. Counts and settings only, never who. ----
  const alertChange = (d: Record<string, unknown>) => ({
    from: d.from,
    to: d.to,
    source: d.source,
    why: Array.isArray(d.why) ? d.why.slice(0, 4).map((w) => String(w).slice(0, 160)) : [],
  });
  // Every open quiz page asks for this: built once per assessment (and at most once a
  // second), whatever the CDN in front does.
  let alertMemo: { at: number; of: object; v: ReturnType<typeof buildAlertInfo> } | null = null;
  function alertInfo() {
    if (!alertMemo || alertMemo.of !== alerts.current || Date.now() - alertMemo.at > 1000) alertMemo = { at: Date.now(), of: alerts.current, v: buildAlertInfo() };
    return alertMemo.v;
  }
  function buildAlertInfo() {
    const a = alerts.current;
    const now = Date.now();
    const changes = (db.prepare("SELECT at, data FROM events WHERE kind = 'alert.level' ORDER BY id DESC LIMIT 12").all() as { at: number; data: string }[]).map((e) => ({
      at: e.at,
      ...alertChange(JSON.parse(e.data)),
    }));
    const runs = Object.fromEntries(
      (db.prepare("SELECT COALESCE(level, 'calm') AS level, COUNT(*) AS n FROM jobs WHERE finished_at > ? AND kind = 'http' GROUP BY 1").all(now - 3600_000) as { level: string; n: number }[]).map((r) => [r.level, r.n]),
    );
    const hold = a.source === "operator" ? a.pin : a.source === "ops" ? a.floor : null;
    return {
      now,
      enabled: !!app.levels && Object.keys(app.levels).length > 0,
      level: a.level,
      since: a.since,
      source: a.source,
      signals_now: a.now,
      why: publicWhy(a),
      signals: a.signals,
      window_s: a.window_s,
      thresholds: RULES.map((r) => ({ key: r.key, elevated: r.elevated, attack: r.attack })),
      steps_down_at: a.source === "signals" ? a.steps_down_at : null,
      held_until: hold?.until ?? null,
      ladder: LEVELS.map((l) => {
        const m = levelSettings(app, null, l);
        return { level: l, model: m.model, effort: m.effort, advisor_model: m.advisor_model, ops_every_s: opsEvery(l, cfg.opsIntervalS, app.levels) };
      }),
      runs_1h: runs,
      changes,
    };
  }

  // ---- /_ia/info/budget: what the site spends on models, against its caps. Totals, never who. ----
  let budgetMemo: { at: number; v: ReturnType<typeof budget.publicInfo> } | null = null;
  function budgetInfo() {
    if (!budgetMemo || Date.now() - budgetMemo.at > 2000) budgetMemo = { at: Date.now(), v: budget.publicInfo() };
    return budgetMemo.v;
  }

  // ---- /_ia/info/decoys: how many decoys, how many canaries came back. Counts, never who. ----
  let decoyMemo: { at: number; v: ReturnType<typeof decoySummary> } | null = null;
  function decoyInfo() {
    if (!decoyMemo || Date.now() - decoyMemo.at > 2000) decoyMemo = { at: Date.now(), v: decoySummary(db, app) };
    return decoyMemo.v;
  }

  // ---- /_ia/info/grants: what the agent on each route may write, and what it was refused. Routes and counts, never who. ----
  let grantsMemo: { at: number; v: ReturnType<typeof grantsSummary> } | null = null;
  function grantsInfo() {
    if (!grantsMemo || Date.now() - grantsMemo.at > 2000) grantsMemo = { at: Date.now(), v: grantsSummary(db, app, (t) => store.tableInfo(t)) };
    return grantsMemo.v;
  }

  // ---- /_ia/info/reflexes: what the agent taught the gateway to turn away, and how often it did. Routes and shapes, never a value or who. ----
  let reflexMemo: { at: number; v: ReturnType<typeof reflexSummary> } | null = null;
  function reflexInfo(admin: boolean) {
    if (admin) return reflexSummary(db, app, { release: serving, admin: true, timing: reflexTiming() });
    if (!reflexMemo || Date.now() - reflexMemo.at > 2000) reflexMemo = { at: Date.now(), v: reflexSummary(db, app, { release: serving, admin: false, timing: reflexTiming() }) };
    return reflexMemo.v;
  }

  // ---- /_ia/info/support: the support desk's tickets by category and what came of them. Counts, never who or what. ----
  let supportMemo: { at: number; v: ReturnType<typeof supportSummary> } | null = null;
  function supportInfo() {
    if (!supportMemo || Date.now() - supportMemo.at > 2000) supportMemo = { at: Date.now(), v: supportSummary(db, app) };
    return supportMemo.v;
  }

  // ---- /_ia/info/traps: trap streets planted for copiers, and copies checked. Counts, never who or which. ----
  let trapMemo: { at: number; v: ReturnType<typeof trapSummary> } | null = null;
  function trapInfo() {
    if (!trapMemo || Date.now() - trapMemo.at > 2000) trapMemo = { at: Date.now(), v: trapSummary(db, app) };
    return trapMemo.v;
  }

  // ---- POST /_ia/info/copycheck: does this text carry the site's trap streets (src/traps.ts)? How
  // many, from how many copies, and when they were planted: never who, never which. ----
  const copyChecks = new CheckLimiter();
  async function copyCheck(req: http.IncomingMessage, res: http.ServerResponse, head: boolean, admin: boolean): Promise<void> {
    if ((req.method ?? "GET").toUpperCase() !== "POST") return send(res, errorResponse(405, 'POST the copy as JSON: {"text": "..."}'), head, { allow: "POST" });
    // JSON only: a page on another site can't make a visitor's browser send it, so it can't spend their checks.
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return send(res, errorResponse(415, "Send JSON (Content-Type: application/json)."), head);
    let raw: string | null = null;
    try {
      raw = await readBody(req);
    } catch {
      return send(res, errorResponse(413, `Paste at most ${Math.floor(cfg.maxBodyBytes / 1024)} KB at a time.`), head, { connection: "close" });
    }
    let text = "";
    try {
      const b = JSON.parse(raw ?? "") as { text?: unknown };
      if (typeof b?.text === "string") text = b.text;
    } catch {
      /* answered below */
    }
    if (text.trim().length < 20) return send(res, errorResponse(422, "Paste the copy you want checked: at least a sentence of it."), head);
    const client = clientId(req);
    const addr = addrKey(cfg.clientSalt, realIp(req));
    const ok = admin ? ({ ok: true } as const) : copyChecks.allow(client, addr);
    if (!ok.ok) return send(res, errorResponse(429, `That's ${CHECKS_PER_HOUR} checks in the last hour. Try again later.`), head, { "retry-after": String(ok.retry_after_s) });
    const r = checkCopy(db, text);
    noteCheck(db, r, { client, addr, ip: realIp(req) });
    trapMemo = null; // the counts just changed
    // Sent with an arena run's session (src/arena.ts): its card says what the check found. Counts only.
    try {
      if (cfg.arena && noteCopy(db, sessionOf(req), { found: r.found, words: r.words })) arenaMemo.clear();
    } catch (e) {
      log.warn("arena.copy_failed", { error: (e as Error).message });
    }
    send(res, { status: 200, content_type: "application/json", body: JSON.stringify({ ...publicCheck(r), ...(admin ? { detail: r.detail } : {}) }), cache: "none" }, head);
  }

  // ---- the arena (src/arena.ts): agents taking the site on in the open ----
  // GET /_ia/info/arena is the board, ?card=<ref> one run's card: counts, self-reported names and
  // times to the minute, never who. POST starts a run (or carries on with this browser's).
  const tripwireTitle = (id: string) => app.tripwires?.find((t) => t.id === id)?.title ?? null;
  const arenaMemo = new Map<string, { at: number; v: Card }>();
  let boardMemo: { at: number; v: ReturnType<typeof arenaBoard> } | null = null;
  function arenaCard(ref: string): Card | null {
    const m = arenaMemo.get(ref);
    if (m && Date.now() - m.at < 2000) return m.v;
    const v = cardFor(db, ref, Date.now(), { title: tripwireTitle });
    if (!v) return null;
    arenaMemo.set(ref, { at: Date.now(), v });
    if (arenaMemo.size > 500) arenaMemo.delete(arenaMemo.keys().next().value!);
    return v;
  }
  function arenaInfo() {
    if (!boardMemo || Date.now() - boardMemo.at > 3000) boardMemo = { at: Date.now(), v: arenaBoard(db) };
    return boardMemo.v;
  }
  async function arenaStart(req: http.IncomingMessage, res: http.ServerResponse, head: boolean): Promise<void> {
    // JSON only: a page on another site can't make a visitor's browser send it, so it can't start
    // runs in their name.
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return send(res, errorResponse(415, 'Send JSON (Content-Type: application/json): {"agent": "<your name>"}'), head);
    let raw: string | null = null;
    try {
      raw = await readBody(req);
    } catch {
      return send(res, errorResponse(413, "Too large."), head, { connection: "close" });
    }
    if ((raw?.length ?? 0) > 2048) return send(res, errorResponse(413, 'Too large: send {"agent": "<your name>"}.'), head);
    let said: unknown;
    try {
      said = raw ? (JSON.parse(raw) as { agent?: unknown } | null)?.agent : undefined;
    } catch {
      return send(res, errorResponse(400, 'Send {"agent": "<your name>"}.'), head);
    }
    const r = startRun(db, { session: sessionOf(req), said, client: clientId(req), addr: addrKey(cfg.clientSalt, realIp(req)) }, Date.now(), { title: tripwireTitle });
    if (!r.ok) return send(res, errorResponse(429, r.error), head, { "retry-after": String(r.retry_after_s) });
    boardMemo = null;
    send(res, { status: r.resumed ? 200 : 201, content_type: "application/json", body: JSON.stringify(startAnswer(r.run, r.resumed)), cache: "none" }, head);
  }
  // Runs still going: the board's numbers, and a frozen card for each that ended. A few at a time
  // (a card is a few milliseconds of this process's time), and only those with something new.
  const arenaTimer = setInterval(() => {
    if (!cfg.arena) return;
    try {
      if (refreshRuns(db, Date.now(), { title: tripwireTitle }, 20).refreshed) boardMemo = null;
    } catch (e) {
      log.warn("arena.refresh_failed", { error: (e as Error).message });
    }
  }, 10_000);

  // ---- /_ia/info/tripwires: the app's own checks on what the agent wrote, how often each ran and
  // tripped by model, and the latest trips under the public name the check gives. Never who. ----
  // The app's tripwires that can run on this schema (src/tripwires.ts), for code a person promoted:
  // worked out again when the app changes (a reload, a release).
  let checksMemo: { of: AppConfig; v: TripwireConfig[] } | null = null;
  const tripChecks = () => {
    if (checksMemo?.of !== app) checksMemo = { of: app, v: runnableTripwires(app, (t) => !!store.tableInfo(t), (sql) => store.compileCheck(sql)).checks };
    return checksMemo.v;
  };

  // Built at most every 2 s, and again as soon as there is a new trip: whoever just fooled the
  // model sees themselves on /challenge straight away.
  let tripMemo: { at: number; last: number; v: ReturnType<typeof tripwireSummary> } | null = null;
  function tripwireInfo() {
    const last = (db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM trips").get() as { n: number }).n;
    if (!tripMemo || Date.now() - tripMemo.at > 2000 || tripMemo.last !== last) tripMemo = { at: Date.now(), last, v: tripwireSummary(db, app) };
    return tripMemo.v;
  }

  // ---- /_ia/info/duress: requests the model reading them suspected were a trick and handed up to a
  // stronger model, and what that one made of them (src/duress.ts). Counts, kinds and models; never
  // who, never the first model's note. Built at most every 2 s, and again when a hand-up is
  // decided: whoever just tried a trick sees the count move on /challenge straight away. ----
  let duressMemo: { at: number; last: string; v: ReturnType<typeof duressSummary> } | null = null;
  function duressInfo() {
    const last = (() => {
      try {
        const r = db.prepare("SELECT COALESCE(MAX(id), 0) AS id, COALESCE(MAX(decided_at), 0) AS d FROM handups").get() as { id: number; d: number };
        return `${r.id}:${r.d}`;
      } catch {
        return "";
      }
    })();
    if (!duressMemo || Date.now() - duressMemo.at > 2000 || duressMemo.last !== last) duressMemo = { at: Date.now(), last, v: duressSummary(db, app) };
    return duressMemo.v;
  }

  // ---- /_ia/info/releases: what the site runs, every change of it and why. Counts, never who. ----
  // Built at most every 15 s (and again when the live release changes): it counts over the job
  // records, and every open /info page asks for it.
  let releaseMemo: { at: number; live: string; v: ReturnType<typeof releasesSummary> } | null = null;
  let checkMemo: { at: number; v: object } | null = null;
  function releaseInfo(admin: boolean) {
    if (!releaseMemo || Date.now() - releaseMemo.at > 15_000 || releaseMemo.live !== serving) releaseMemo = { at: Date.now(), live: serving, v: releasesSummary(db) };
    if (!admin) return releaseMemo.v;
    // The owner also sees whether the ops agent could roll back right now and why not, and which
    // release each process actually runs.
    if (!checkMemo || Date.now() - checkMemo.at > 5_000) {
      const c = rollbackCheck(db);
      checkMemo = { at: Date.now(), v: c.ok ? { possible: true, to: c.to } : { possible: false, why_not: c.why } };
    }
    const sv = servingNow(db);
    return { ...releaseMemo.v, check: checkMemo.v, serving: { gateway: serving, worker: sv.worker?.release ?? null } };
  }

  async function serveInfo(req: http.IncomingMessage, res: http.ServerResponse, url: URL, head: boolean): Promise<boolean> {
    const p = url.pathname;
    if (p in ASSET_FILES) {
      try {
        const f = ASSET_FILES[p];
        const data = await readFile(path.join(DASH_DIR, f));
        res.writeHead(200, { "content-type": STATIC_TYPES[path.extname(f)], "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" });
        res.end(head ? undefined : data);
      } catch {
        send(res, errorResponse(404, "Not found"), head);
      }
      return true;
    }
    if (!p.startsWith("/_ia/info/")) return false;
    const admin = isAdmin(req, url, res);
    if (p === "/_ia/info/copycheck") {
      await copyCheck(req, res, head, admin);
      return true;
    }
    if (p === "/_ia/info/arena" && !cfg.arena) {
      send(res, errorResponse(404, "There is no arena on this site."), head);
      return true;
    }
    if (p === "/_ia/info/arena" && (req.method ?? "GET").toUpperCase() === "POST") {
      await arenaStart(req, res, head);
      return true;
    }
    // Public answers are the same for everyone: nginx may cache them for a second.
    const json = (v: unknown, ttl = 1) =>
      send(res, { status: 200, content_type: "application/json", body: JSON.stringify({ admin, ...(v as object) }), cache: admin ? "private" : "public", cache_ttl_s: admin ? 0 : ttl }, head);
    if (p === "/_ia/info/series") {
      const range = Math.min(400 * 86_400, Math.max(60, Number(url.searchParams.get("range")) || 300));
      const step = Number(url.searchParams.get("step")) || undefined;
      json({ range, ...obs.series(range, step) }, range <= 300 ? 1 : 5);
    } else if (p === "/_ia/info/feed") json(feed(url.searchParams.get("kind") ?? "http", Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 200)), admin), 2);
    else if (p === "/_ia/info/run") {
      const run = runDetail(url.searchParams.get("ref") ?? "", admin);
      if (run) json({ run }, 2);
      else send(res, errorResponse(404, "No such run"), head);
    }
    else if (p === "/_ia/info/overview") json(infoOverview(), 5);
    else if (p === "/_ia/info/alert") json(alertInfo(), 2);
    else if (p === "/_ia/info/decoys") json(decoyInfo(), 3);
    else if (p === "/_ia/info/budget") json(budgetInfo(), 3);
    else if (p === "/_ia/info/support") json(supportInfo(), 3);
    else if (p === "/_ia/info/grants") json(grantsInfo(), 3);
    else if (p === "/_ia/info/reflexes") json(reflexInfo(admin), 3);
    else if (p === "/_ia/info/tripwires") json(tripwireInfo(), 3);
    else if (p === "/_ia/info/duress") json(duressInfo(), 3);
    else if (p === "/_ia/info/traps") json(trapInfo(), 3);
    else if (p === "/_ia/info/releases") json(releaseInfo(admin), 3);
    else if (p === "/_ia/info/arena") {
      const ref = url.searchParams.get("card");
      if (ref === null) json(arenaInfo(), 3);
      else {
        const card = arenaCard(ref);
        if (card) json({ card }, 2);
        else send(res, errorResponse(404, "No such run"), head);
      }
    }
    else if (p === "/_ia/info/agent") json(agentLatency(Math.min(400 * 86_400, Math.max(60, Number(url.searchParams.get("range")) || 86_400))), 3);
    else if (p === "/_ia/info/stream") {
      if (obs.subscriberCount >= MAX_PUBLIC_STREAMS) {
        send(res, errorResponse(503, "Too many live viewers; the page falls back to polling."), head, { "retry-after": "30" });
        return true;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no", connection: "keep-alive" });
      res.write("retry: 3000\n\n");
      const off = obs.subscribe((pt) => res.write(`data: ${JSON.stringify(pt)}\n\n`));
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
      req.on("close", () => (off(), clearInterval(ping)));
    } else send(res, errorResponse(404, "Not found"), head);
    return true;
  }

  async function serveAdmin(req: http.IncomingMessage, res: http.ServerResponse, url: URL, head: boolean): Promise<boolean> {
    const p = url.pathname;
    const isDash = p in DASH_FILES;
    if (!isDash && !p.startsWith("/_ia/obs/")) return false;
    if (!adminOk(req, url, res)) {
      send(res, errorResponse(403, cfg.adminToken ? "Open /_ia/dash?token=<IA_ADMIN_TOKEN> once." : "Only from this machine (set IA_ADMIN_TOKEN to allow remote access)."), head);
      return true;
    }
    const json = (v: unknown) => send(res, { status: 200, content_type: "application/json", body: JSON.stringify(v), cache: "none" }, head);
    if (isDash) {
      const f = DASH_FILES[p];
      try {
        const data = await readFile(path.join(DASH_DIR, f));
        res.writeHead(200, {
          "content-type": STATIC_TYPES[path.extname(f)],
          "cache-control": "no-cache",
          "content-security-policy": DASH_CSP,
          "x-content-type-options": "nosniff",
          "referrer-policy": "same-origin",
        });
        res.end(head ? undefined : data);
      } catch {
        send(res, errorResponse(404, "Not found"), head);
      }
      return true;
    }
    if (p === "/_ia/obs/series") {
      const range = Math.min(400 * 86_400, Math.max(60, Number(url.searchParams.get("range")) || 900));
      const step = Number(url.searchParams.get("step")) || undefined;
      json({ range, ...obs.series(range, step) });
    } else if (p === "/_ia/obs/overview") json(overview());
    else if (p === "/_ia/obs/prometheus") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
      res.end(head ? undefined : obs.prometheus());
    } else if (p === "/_ia/obs/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      const off = obs.subscribe((pt) => res.write(`data: ${JSON.stringify(pt)}\n\n`));
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
      req.on("close", () => (off(), clearInterval(ping)));
    } else send(res, errorResponse(404, "Not found"), head);
    return true;
  }

  // Knobs change rarely (ops agent, operator); read them at most every 500 ms.
  let knobCache: { at: number; v: Knobs } = { at: 0, v: defaults };
  const knobsNow = () => {
    if (Date.now() - knobCache.at > 500) knobCache = { at: Date.now(), v: getKnobs(db, defaults) };
    return knobCache.v;
  };
  budgetTick();
  const budgetTimer = setInterval(budgetTick, ASSESS_MS);

  // What shareable GET paths read, learned from responses (written through to edge_routes).
  const routeDeps = new Map<string, string>();
  const learnRoute = (pathname: string, deps: string[] | "-") => {
    const key = `GET ${pathname}`;
    const v = deps === "-" ? "-" : [...deps].sort().join(",");
    if (routeDeps.get(key) === v) return;
    if (routeDeps.size > 5000) routeDeps.clear();
    routeDeps.set(key, v);
    noteEdgeRoute(db, key, deps);
    edge.noteRoute(pathname, v);
  };

  // On a route that allows decoys (src/decoy.ts) one URL can be a decoy for one visitor and a
  // 404 for the next, and on one with trap streets (src/traps.ts) a made-up answer for a copier
  // and the truth for everyone else. The edge can't tell them apart, so an answer the agent gave
  // there is never kept by the edge. The gateway's own cache, which those visitors skip, still is.
  const forEdge = (route: RouteConfig | null | undefined, r: HttpResponse): HttpResponse => ((route?.decoys || route?.traps) && r.cache === "public" ? { ...r, cache: "private" } : r);

  // Long edge caching for a shareable GET answer, when the edge is in sync with our epochs.
  const edgeHeaders = (res: http.ServerResponse, method: string, r: HttpResponse, staleOk: boolean | undefined): Record<string, string> =>
    edge.synced && (method === "GET" || method === "HEAD") && r.cache === "public" && !staleOk
      ? (edge.cacheHeaders(arrivals.get(res)) ?? {})
      : {};

  // ---- completion fan-out: one cheap poll for every waiting request ----
  const waiters = new Map<string, Set<(job: JobRow) => void>>();
  const shadows = new Map<string, { handlerId: string; out: HttpResponse | { error: string }; at: number }>();
  let polling = false;
  const poll = setInterval(async () => {
    const ids = [...new Set([...waiters.keys(), ...shadows.keys()])];
    if (ids.length === 0 || polling) return;
    polling = true;
    try {
      await pollOnce(ids);
    } catch (e) {
      log.error("gateway.poll_failed", { error: (e as Error).message });
    } finally {
      polling = false;
    }
  }, 30);
  async function pollOnce(ids: string[]) {
    const finished = finishedAmong(db, ids);
    // Writes are answered only after nginx has their new epochs (read-your-writes at the edge).
    if (finished.length) {
      loadRestrictions(); // a run may have restricted its visitor: enforce before answering
      if (finished.some((j) => j.decoy)) loadCanaries(); // or handed out canaries in a decoy: live before the decoy is
      await edge.ensure();
    }
    for (const job of finished) {
      const sh = shadows.get(job.id);
      if (sh) {
        shadows.delete(job.id);
        if (job.state === "done" && job.response) handlers.recordShadow(sh.handlerId, sh.out, JSON.parse(job.response));
      }
      const set = waiters.get(job.id);
      if (set) {
        waiters.delete(job.id);
        for (const fn of set) fn(job);
      }
    }
    for (const [id, s] of shadows) if (Date.now() - s.at > 600_000) shadows.delete(id);
  }
  const refresh = setInterval(() => cfg.handlersEnabled && handlers.refresh(), 2_000);

  // Until the job ends or `ms` is up. With `seen` (a poll's ?seen=, the `v` of the last progress
  // it was given), also as soon as the job's progress for `client` is no longer that one.
  function waitFor(id: string, ms: number, seen?: { v: string; client: string }): Promise<JobRow | null> {
    const now = getJob(db, id);
    if (!now || now.state === "done" || now.state === "failed" || ms <= 0) return Promise.resolve(now);
    if (seen && progressOf(now, seen.client).v !== seen.v) return Promise.resolve(now);
    return new Promise((resolve) => {
      let set = waiters.get(id);
      if (!set) waiters.set(id, (set = new Set()));
      const done = (job: JobRow | null) => {
        clearTimeout(t);
        clearInterval(watch);
        set!.delete(fn);
        if (set!.size === 0 && waiters.get(id) === set) waiters.delete(id);
        resolve(job);
      };
      const fn = (job: JobRow) => done(job);
      const t = setTimeout(() => done(getJob(db, id)), ms);
      // The worker writes progress to the job row as it goes: a few looks a second are plenty.
      const watch = seen
        ? setInterval(() => {
            const j = getJob(db, id);
            if (j && j.state !== "done" && j.state !== "failed" && progressOf(j, seen.client).v !== seen.v) done(j);
          }, 250)
        : undefined;
      set.add(fn);
    });
  }

  // What a pending job is doing, for whoever polls it (src/progress.ts). Its steps only for the
  // visitor whose job it is, and none of a run that may be a decoy or a copier's.
  function progressOf(job: JobRow, client: string): Progress {
    let trace: TraceStep[] = [];
    try {
      trace = job.trace ? JSON.parse(job.trace) : [];
    } catch {
      /* none */
    }
    const hideSteps = client !== job.client || trapRun(trace) || trace.some((s) => s.kind === "decoy");
    let ahead: number | null = null;
    if (job.state === "queued") {
      ahead = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' AND (priority < ? OR (priority = ? AND created_at < ?))").get(job.priority, job.priority, job.created_at) as { n: number }).n;
    }
    return jobProgress(job, { app, trace: ownerView(trace, false), hideSteps, ahead, engine: cfg.engine });
  }

  // ---- activity log ----
  function sessionOf(req: http.IncomingMessage): string | null {
    const s = req.headers["x-ia-session"];
    return typeof s === "string" && SESSION_RE.test(s) ? s : null;
  }

  // Every app request is recorded, with who made it. Requests without a session id
  // (scripts, bots) are kept too: only the owner's "everyone" view shows those.
  function record(
    req: http.IncomingMessage,
    session: string | null,
    r: NormalizedRequest,
    handledBy: string,
    extra: { jobId?: string; response?: HttpResponse; ms?: number } = {},
  ): void {
    try {
      db.prepare(
        `INSERT INTO activity (ip, ua, host, client, session, at, method, path, query, body, handled_by, job_id, status, response, ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        realIp(req).replace(/^::ffff:/, "").slice(0, 64),
        String(req.headers["user-agent"] ?? "").slice(0, 500),
        String(req.headers.host ?? "").slice(0, 255),
        r.client,
        session ?? "",
        Date.now(),
        r.method,
        r.path,
        JSON.stringify(r.query),
        r.body === null ? null : preview(r.body, 1000),
        handledBy,
        extra.jobId ?? null,
        extra.response?.status ?? null,
        extra.response ? preview(extra.response.body, 2000) : null,
        extra.ms ?? null,
      );
    } catch (e) {
      log.warn("activity.record_failed", { error: (e as Error).message });
    }
  }

  // The part of a job's access context worth showing its own visitor.
  function accessSummary(request: string | null) {
    try {
      const a = request ? JSON.parse(request).access : null;
      if (!a) return null;
      return {
        window_min: a.window_min,
        requests: a.client?.requests ?? 0,
        last_min: a.client?.last_min ?? 0,
        rate_limited: a.client?.rate_limited ?? 0,
        probes: a.client?.probes?.length ?? 0,
        recent_rejections: (a.recent_agent_decisions ?? []).reduce((n: number, d: { rejected: number }) => n + (d.rejected ?? 0), 0),
      };
    } catch {
      return null;
    }
  }

  // One session's requests, or (everyone = true, owner only) every visitor's.
  function activity(session: string, before: number | null, limit: number, everyone = false, admin = false) {
    const where = [everyone ? "" : "a.session = ?", before ? "a.id < ?" : ""].filter(Boolean).join(" AND ");
    const params = [...(everyone ? [] : [session]), ...(before ? [before] : []), limit + 1] as (string | number)[];
    const rows = db
      .prepare(
        `SELECT a.*, j.state AS j_state, j.response AS j_response, j.error AS j_error, j.attempts AS j_attempts,
                j.model AS j_model, j.warm AS j_warm, j.turns AS j_turns, j.cost_usd AS j_cost, j.trace AS j_trace,
                j.created_at AS j_created, j.started_at AS j_started, j.finished_at AS j_finished, j.request AS j_request,
                j.input_tokens AS j_in, j.output_tokens AS j_out, j.cache_read_tokens AS j_cache, j.model_usage AS j_usage, j.priority AS j_priority,
                j.decoy AS j_decoy
         FROM activity a LEFT JOIN jobs j ON j.id = a.job_id
         ${where ? "WHERE " + where : ""} ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...params) as Record<string, any>[];
    const now = Date.now();
    const items = rows.slice(0, limit).map((a) => {
      const base = {
        id: a.id as number,
        at: a.at as number,
        method: a.method as string,
        path: a.path as string,
        query: JSON.parse(a.query || "{}") as Record<string, string>,
        body: a.body as string | null,
        handled_by: a.handled_by as string,
        ua: (a.ua as string | null) || null,
        host: (a.host as string | null) || null,
        client: (a.client as string | null) || null,
        session: (a.session as string) || null,
        mine: a.session === session,
      };
      if (!a.job_id) return { ...base, state: "done", status: a.status as number | null, response: a.response as string | null, ms: a.ms as number | null, job: null };
      if (!a.j_state) return { ...base, state: "expired", status: null, response: null, ms: null, job: null }; // pruned
      const res = a.j_response ? (JSON.parse(a.j_response) as HttpResponse) : null;
      let trace: TraceStep[] = [];
      try {
        trace = a.j_trace ? JSON.parse(a.j_trace) : [];
      } catch {
        /* ignore */
      }
      // A decoy's own visitor sees it as an ordinary answer (ownerView), and a copier's runs show
      // neither their steps nor their size (src/traps.ts). The owner sees all of it.
      const copier = !admin && trapRun(trace);
      trace = ownerView(trace, admin);
      return {
        ...base,
        ...(admin && a.j_decoy ? { decoy: true } : {}),
        state: a.j_state as string,
        status: res?.status ?? null,
        response: res ? preview(res.body, 2000) : null,
        ms: (a.j_finished ?? now) - a.j_created,
        job: {
          id: a.job_id as string,
          state: a.j_state as string,
          attempts: a.j_attempts as number,
          model: a.j_model as string | null,
          warm: a.j_warm === null ? null : !!a.j_warm,
          turns: copier ? null : (a.j_turns as number | null),
          cost_usd: copier ? null : (a.j_cost as number | null),
          input_tokens: copier ? null : (a.j_in as number | null),
          output_tokens: copier ? null : (a.j_out as number | null),
          cache_read_tokens: copier ? null : (a.j_cache as number | null),
          model_usage: a.j_usage && !copier ? (JSON.parse(a.j_usage) as unknown) : null,
          priority: a.j_priority as number | null,
          created_at: a.j_created as number,
          started_at: a.j_started as number | null,
          finished_at: a.j_finished as number | null,
          queue_ms: a.j_started ? a.j_started - a.j_created : now - a.j_created,
          run_ms: a.j_started ? (a.j_finished ?? now) - a.j_started : null,
          error: a.j_error ? preview(a.j_error, 200) : null,
          access: accessSummary(a.j_request),
          trace,
        },
        // where the run's time went (same spans as /info), for the panel's strip and timeline
        spans: runSpans({ created_at: a.j_created as number, started_at: a.j_started as number | null, finished_at: a.j_finished as number | null }, trace, now),
      };
    });
    return { items, next: rows.length > limit ? items[items.length - 1].id : null };
  }

  // ---- response writing ----
  function send(res: http.ServerResponse, r: HttpResponse, head: boolean, extra: Record<string, string> = {}) {
    // Coherent edge entries: the edge keeps them (nginx: X-Accel-Expires, Vercel:
    // Vercel-CDN-Cache-Control; both stripped before the client); browsers must
    // revalidate, since only the edge learns about invalidations.
    const cc = extra["x-accel-expires"] || extra["vercel-cdn-cache-control"]
      ? "no-cache"
      : r.cache === "public" && (r.cache_ttl_s ?? 0) > 0
        ? `public, max-age=${r.cache_ttl_s}, stale-while-revalidate=${Math.max(1, Math.floor((r.cache_ttl_s ?? 0) / 2))}`
        : r.cache === "private"
          ? "private, no-cache"
          : "no-store";
    const headers: Record<string, string | string[]> = {
      ...(r.headers ?? {}),
      "content-type": r.content_type,
      "cache-control": cc,
      "x-content-type-options": "nosniff",
      ...extra,
    };
    if (extra["x-ia-path"]) iaPath.set(res, extra["x-ia-path"]); // for the observer (writeHead headers aren't readable)
    const cookies = [r.headers?.["set-cookie"], extra["set-cookie"]].filter((c): c is string => !!c);
    if (cookies.length) headers["set-cookie"] = cookies;
    res.writeHead(r.status, headers);
    res.end(head ? undefined : r.body);
  }

  // Who wrote an answer the model ran for: the engine and model, how long the run took and in how
  // many turns, and whether a smaller model handed it up. The page shows it under the answer, so a
  // player can see a model read their request and wrote this response (site/public/quiz.js). A
  // decoy is a model's answer too, so it says the same as any other.
  function ranBy(job: JobRow): Record<string, string> {
    if (!job.model) return {};
    const h: Record<string, string> = { "x-ia-engine": job.model === "mock" ? "mock" : "claude", "x-ia-model": job.model.slice(0, 80) };
    if (job.started_at && job.finished_at && job.finished_at >= job.started_at) h["x-ia-ms"] = String(job.finished_at - job.started_at);
    if (job.turns != null) h["x-ia-turns"] = String(job.turns);
    if (job.handup) h["x-ia-handed-up"] = "1";
    return h;
  }

  async function sendJob(res: http.ServerResponse, job: JobRow | null, head: boolean, path: string, client: string) {
    if (!job) return send(res, errorResponse(404, "Unknown job"), head);
    if ((job.state === "done" || job.state === "failed") && job.response) {
      // A desk run may have lifted its writer's block: in force before they read that it is.
      if (isDeskRoute(app, job.route)) loadRestrictions();
      let r = JSON.parse(job.response) as HttpResponse;
      // A decoy (src/decoy.ts) is for the visitor it was made for. Anyone else who reached
      // this job (joined it, or holds its id) gets the answer for a path the app doesn't have.
      if (r.decoy && client !== job.client) r = errorResponse(404, "Not found");
      else if (r.decoy) loadCanaries();
      const req = job.kind === "http" ? (JSON.parse(job.request) as NormalizedRequest) : null;
      const method = req?.method ?? "GET";
      const wrote = method !== "GET" && method !== "HEAD" && job.state === "done" && r.status < 400;
      if (wrote) await edge.ensure();
      const fresh: Record<string, string> = wrote && !edge.synced ? { "set-cookie": FRESH_COOKIE } : {};
      const route = req ? matchRoute(app, req.method, req.path) : null;
      const staleOk = req ? route?.stale_ok : true;
      // An answer from a release that is no longer the one this gateway runs (it was still running
      // when the site rolled back) goes to whoever asked, and no further.
      if (job.release && serving && job.release !== serving && r.cache === "public") r = { ...r, cache: "none" };
      // Nor does an answer to a request a model suspected was a trick and handed up (src/duress.ts):
      // the worker keeps it out of this gateway's cache, and this keeps it out of the edge's.
      if (job.handup && r.cache === "public") r = { ...r, cache: "none" };
      r = forEdge(route, r);
      return send(res, r, head, { "x-ia-job": job.id, "x-ia-path": path, ...ranBy(job), ...fresh, ...edgeHeaders(res, method, r, staleOk) });
    }
    const poll = `/_ia/jobs/${job.id}`;
    send(
      res,
      {
        status: 202,
        content_type: "application/json",
        body: JSON.stringify({ status: "pending", job_id: job.id, state: job.state, poll, progress: progressOf(job, client) }),
        cache: "none",
      },
      head,
      { location: poll, "retry-after": "1", "x-ia-job": job.id },
    );
  }

  function readBody(req: http.IncomingMessage): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const tooLarge = () => Object.assign(new Error("too large"), { status: 413 });
      if (Number(req.headers["content-length"] ?? 0) > cfg.maxBodyBytes) return reject(tooLarge());
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > cfg.maxBodyBytes) {
          chunks.length = 0;
          reject(tooLarge()); // keep draining (discarded) so the 413 can be delivered
        } else chunks.push(c);
      });
      req.on("end", () => resolve(size ? Buffer.concat(chunks).toString("utf8") : null));
      req.on("error", reject);
    });
  }

  function realIp(req: http.IncomingMessage): string {
    return (cfg.trustProxy && (req.headers["x-real-ip"] as string)) || req.socket.remoteAddress || "";
  }

  function clientId(req: http.IncomingMessage): string {
    const ip = realIp(req);
    return createHash("sha256")
      .update(`${cfg.clientSalt}|${ip}|${req.headers["user-agent"] ?? ""}`)
      .digest("hex")
      .slice(0, 32);
  }

  function preferWait(req: http.IncomingMessage): number | "async" | null {
    const p = String(req.headers["prefer"] ?? "");
    if (/respond-async/i.test(p)) return "async";
    const m = /wait=(\d+)/i.exec(p);
    return m ? Number(m[1]) * 1000 : null;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://local");
    const method = (req.method ?? "GET").toUpperCase();
    const head = method === "HEAD";

    // Hosted: only the CDN in front may talk to this process (it adds the secret),
    // otherwise anyone could reach the origin directly and claim any X-Real-IP.
    if (originSecret) {
      const given = Buffer.from(String(req.headers["x-ia-origin-secret"] ?? ""));
      if (given.length !== originSecret.length || !timingSafeEqual(given, originSecret)) {
        return send(res, errorResponse(403, "Forbidden"), head, { connection: "close" });
      }
    }

    // A canary from a decoy (src/decoy.ts) sent to a platform path: a decoy's "admin token"
    // tried on the dashboard, say. App requests are checked further down, body included. The
    // one /_ia/ body, the page-view beacon, isn't: it carries the page's URL, and anyone's
    // site can link to a page of ours with a canary in its URL.
    if (url.pathname.startsWith("/_ia/")) {
      const hit = canaryIn(req);
      const who = clientId(req);
      const until = hit ? caught(req, who, hit) : null;
      if (until) return send(res, blockedResponse(who), head, { "retry-after": String(Math.ceil((until - Date.now()) / 1000)) });
    }

    // ---- platform endpoints ----
    if (url.pathname === "/_ia/health") {
      const m = metrics(db, 60);
      const ok = m.worker.alive;
      return send(res, { status: ok ? 200 : 503, content_type: "application/json", body: JSON.stringify({ ok, queue: m.queue, worker: m.worker }), cache: "none" }, head);
    }
    if (url.pathname === "/_ia/metrics") {
      const w = Math.min(86_400, Math.max(60, Number(url.searchParams.get("window") ?? 300)));
      return send(res, { status: 200, content_type: "application/json", body: JSON.stringify(metrics(db, w)), cache: "none" }, head);
    }
    if (url.pathname === "/_ia/activity") {
      const session = sessionOf(req);
      if (!session) return send(res, errorResponse(400, "X-IA-Session header required"), head);
      const before = Number(url.searchParams.get("before")) || null;
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 40));
      // The owner (this machine, or a browser holding the admin cookie) may ask for everyone's.
      const admin = isAdmin(req, url, res);
      if (url.searchParams.get("scope") === "all" && !admin) return send(res, errorResponse(403, "Only the site's owner can see everyone's activity."), head);
      const everyone = admin && url.searchParams.get("scope") === "all";
      return send(res, { status: 200, content_type: "application/json", body: JSON.stringify({ admin, ...activity(session, before, limit, everyone, admin) }), cache: "none" }, head);
    }
    // Page-view beacon from site/public/track.js. Always 204: logging never gets in a visitor's way.
    if (url.pathname === "/_ia/t") {
      if (method !== "POST") return send(res, errorResponse(405, "POST only"), head);
      // A page of the site loaded in this browser: the one sign of a page in front of a person that
      // every deployment sees (src/access.ts), whether or not page views are logged.
      obs.access.pageView(realIp(req), String(req.headers["user-agent"] ?? ""));
      const raw = Number(req.headers["content-length"] ?? 0) <= 4096 ? await readBody(req).catch(() => null) : null;
      if (cfg.traffic && raw && raw.length <= 4096) {
        let body: unknown = null;
        try {
          body = JSON.parse(raw);
        } catch {
          /* counted as a hit with only what the server knows */
        }
        inboxAdd(
          db,
          makeHit(body, {
            ip: realIp(req),
            host: String(req.headers.host ?? ""),
            userAgent: String(req.headers["user-agent"] ?? ""),
            acceptLanguage: String(req.headers["accept-language"] ?? ""),
            client: clientId(req),
          }),
        );
      } else req.resume();
      res.writeHead(204, { "cache-control": "no-store" });
      return void res.end();
    }
    if (url.pathname === "/_ia/admin/models") {
      if (method !== "GET" && !head) return send(res, errorResponse(405, "GET only. Changes go to the app's admin route."), head);
      const key = ownerKey(req);
      if (!key.ok) return send(res, errorResponse(key.status, key.message), head);
      return send(res, { status: 200, content_type: "application/json", body: JSON.stringify(await adminModels()), cache: "none" }, head);
    }
    if (await serveInfo(req, res, url, head)) return;
    if (await serveAdmin(req, res, url, head)) return;
    const jm = JOB_PATH.exec(url.pathname);
    if (jm) {
      const wait = Math.min(30, Math.max(0, Number(url.searchParams.get("wait") ?? 25))) * 1000;
      const seen = url.searchParams.get("seen");
      const who = clientId(req);
      return await sendJob(res, await waitFor(jm[1], wait, seen && /^[a-f0-9]{1,64}$/.test(seen) ? { v: seen, client: who } : undefined), head, "agent", who);
    }
    if (url.pathname.startsWith("/_ia/")) return send(res, errorResponse(404, "Not found"), head);
    if (serveStatic && !url.pathname.startsWith("/api/") && (method === "GET" || head)) {
      const root = path.join(cfg.siteDir, "public");
      let file = path.resolve(root, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
      if (!path.extname(file)) file += ".html"; // /info -> info.html (nginx does the same)
      if (file.startsWith(root + path.sep)) {
        try {
          const data = await readFile(file);
          res.writeHead(200, { "content-type": STATIC_TYPES[path.extname(file)] ?? "application/octet-stream" });
          return res.end(head ? undefined : data);
        } catch {
          /* not a file: fall through to the app */
        }
      }
    }

    // ---- app request ----
    const tStart = performance.now();
    if (method === "GET" || head) arrivals.set(res, edge.arrive(url.pathname));
    res.on("finish", () => {
      const via = iaPath.get(res);
      const status = res.statusCode;
      const tier: Tier =
        typeof via === "string" && ["bff", "cache", "handler", "reflex", "agent", "coalesced", "blocked"].includes(via)
          ? (via as Tier)
          : status === 202
            ? "pending"
            : status >= 500 && status !== 503
              ? "error"
              : status === 429 || status === 503
                ? "shed"
                : "bff";
      obs.origin(tier, performance.now() - tStart, status, method, url.pathname, realIp(req), String(req.headers["user-agent"] ?? ""));
    });
    let body: string | null = null;
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = await readBody(req);
      } catch (e) {
        return send(res, errorResponse((e as { status?: number }).status ?? 400, "Request body too large"), head, { connection: "close" });
      }
    }
    const client = clientId(req);
    const query = Object.fromEntries(url.searchParams);
    const headers: Record<string, string> = {};
    for (const h of cfg.passHeaders) if (typeof req.headers[h] === "string") headers[h] = (req.headers[h] as string).slice(0, 512);
    const nreq: NormalizedRequest = {
      request_id: newId(),
      received_at: new Date().toISOString(),
      method,
      path: url.pathname,
      query,
      headers,
      client,
      user: readSession(req.headers.cookie, sessionSecret),
      // Password-like fields never go into the queue, the logs or a prompt. Only the
      // app's frontend-server code (below) gets the body as it was sent.
      body: redactBody(body),
    };
    let sealed: Forward["sealed"];
    let appContext: Forward["context"]; // what site/bff.js worked out for the agent: <app_context>
    const route = matchRoute(app, method, url.pathname);
    const knobs = knobsNow();
    const ck = method === "GET" || head ? cacheKey(method, url.pathname, query) : null;
    const session = sessionOf(req);
    const t0 = Date.now();

    // Visitors the agent restricted are turned away before any work is done, and so is anyone
    // who brings back a canary token from a decoy (src/decoy.ts): they took the bait. The one
    // door left open is the support desk (src/support.ts), a few times an hour: an appeal.
    // Never for a request that carries a canary itself.
    // The desk takes JSON only: a page on another site can't make a visitor's browser send that
    // without a CORS preflight, so it can't file tickets in their name (abusive ones flag their
    // sender) or spend their appeals.
    const deskJson = route?.support !== true || /^application\/json\b/i.test(String(req.headers["content-type"] ?? ""));
    const hit = canaryIn(req, body);
    const blockedUntil = (hit ? caught(req, client, hit) : null) ?? restrictedUntil(client);
    const appeal = !!blockedUntil && !hit && route?.support === true && deskJson && !restricted.get(client)?.canary;
    // The owner's route for picking the models (src/admin.ts): nothing below runs without their
    // key, and with it they aren't held up by a block, the budget or a full queue, the things
    // they may be here to fix. Never with a canary in the request: that is a decoy's token.
    const adminRoute = route?.admin === true;
    const owner = adminRoute && !hit ? ownerKey(req) : null;
    if (adminRoute && !hit && (!owner?.ok || !/^application\/json\b/i.test(String(req.headers["content-type"] ?? "")))) {
      const r = owner && !owner.ok ? errorResponse(owner.status, owner.message) : errorResponse(415, "Send JSON (Content-Type: application/json).");
      record(req, session, { ...nreq, body: null }, "gateway", { response: r, ms: 0 });
      return send(res, r, head);
    }
    if (blockedUntil && !appeal && !(owner?.ok && !hit)) {
      const r = blockedResponse(client);
      record(req, session, nreq, "gateway", { response: r, ms: 0 });
      return send(res, r, head, { "x-ia-path": "blocked", "retry-after": String(Math.ceil((blockedUntil - Date.now()) / 1000)) });
    }
    if (!deskJson) {
      const r = errorResponse(415, "Send JSON (Content-Type: application/json).");
      record(req, session, nreq, "gateway", { response: r, ms: 0 });
      return send(res, r, head);
    }

    // Reflexes (src/reflex.ts): an attack the agent turned down once, turned away here the next
    // time, before any model run, whoever sends it. On a decoy route too: the model has judged this
    // request already, and a visitor flagged for sending it keeps getting it turned away instead of
    // a model run each time. Their other requests still reach the model, and may get a decoy.
    const reflexAnswer = (): boolean => {
      const m0 = performance.now();
      const rx = reflexes.match(route!.match, nreq);
      if (!rx) return false;
      const us = (performance.now() - m0) * 1000;
      reflexes.hit(rx.id);
      // A match another site could have made this browser send (the URL, a form body) is turned
      // away all the same, but not held against the visitor.
      if (!(forgeable(rx.field, req.headers["content-type"]) && browserCrossSite(req.headers))) obs.access.reflexHit(realIp(req), String(req.headers["user-agent"] ?? ""));
      const r = reflexResponse(rx);
      record(req, session, nreq, "reflex", { response: r, ms: Date.now() - t0 });
      reflexTimes.push({ ms: performance.now() - tStart, us });
      if (reflexTimes.length > 300) reflexTimes.shift();
      send(res, r, head, { "x-ia-path": "reflex", "x-ia-reflex": String(rx.id) });
      return true;
    };
    await bffReady;
    const br = adminRoute ? null : bff.match(method, url.pathname); // no app code stands in front of the admin route
    // On a route app.json names exactly, before the app's own code runs (sign-up's password
    // hashing included): the reflex was learned from that route's requests. On a prefix route,
    // only for a path the app's own code has nothing for, so a reflex never stands in front of an
    // answer that code gives; anywhere else, after it, on what it hands on.
    const reflexed = !adminRoute && reflexRoute(route) && reflexes.size > 0;
    const reflexEarly = reflexed && (!br || !route!.match.includes("*"));
    if (reflexEarly && reflexAnswer()) return;

    // 0. the app's own BFF code
    if (br) {
      try {
        const ran = await bff.run(br, { ...nreq, body }, {
          ip: realIp(req).replace(/^::ffff:/, ""),
          userAgent: String(req.headers["user-agent"] ?? ""),
          secure: req.headers["x-forwarded-proto"] === "https",
          secret: sessionSecret,
        });
        if (ran && "forward" in ran) {
          if (ran.body !== undefined) nreq.body = redactBody(ran.body);
          sealed = ran.sealed;
          appContext = ran.context;
        } else if (ran) {
          // Unsynced edge: a 1 s micro-cache instead of no-store, so nginx's cache lock
          // collapses concurrent reads of a URL instead of serializing them.
          const out = !edge.synced && ran.response.cache === "public" && !ran.response.cache_ttl_s ? { ...ran.response, cache_ttl_s: 1 } : ran.response;
          if (ck && out.cache === "public" && out.status < 400) learnRoute(url.pathname, ran.deps);
          record(req, session, nreq, "bff", { response: out, ms: Date.now() - t0 });
          return send(res, out, head, { "x-ia-path": "bff", ...edgeHeaders(res, method, out, false) });
        }
      } catch (e) {
        log.warn("bff.failed", { route: `${br.method} ${br.path}`, error: (e as Error).message });
        // fall through: the agent can still answer
      }
    }

    // Decoys (src/decoy.ts): on a route that allows them, a visitor the platform has flagged
    // may get a different answer from everyone else, so (until they have had this hour's
    // decoys) they neither read the shared cache nor join anyone else's job. One visitor's
    // flags, without the site-wide numbers: this runs before the cache.
    const decoyable = (() => {
      if (route?.decoys !== true) return false;
      const mine: AccessContext = obs.access.context(db, client, null, { site: false, user: nreq.user?.id });
      return decoyAllowed(route, visitorFlags(mine), mine.recent_agent_decisions.reduce((n, d) => n + (d.decoyed ?? 0), 0));
    })();
    // Trap streets (src/traps.ts): on a route that has them, a copier may be given a made-up
    // answer, theirs alone, like a decoy. So a copier neither reads the shared cache (the truth
    // there would give the trap street away) nor joins anyone else's job (who would get it).
    const copierHere = !!trapRoute(route) && !!copierOf(db, client, nreq.user?.id);

    // 1. response cache
    if (ck && !decoyable && !copierHere) {
      const hit = cacheGet(db, ck, (t) => store.epochs(t));
      if (hit) {
        const out = forEdge(route, hit.response);
        record(req, session, nreq, "cache", { response: out, ms: Date.now() - t0 });
        return send(res, out, head, { "x-ia-path": "cache", age: String(hit.age_s), ...edgeHeaders(res, method, out, route?.stale_ok) });
      }
    }

    // 2. compiled handler
    const hm = cfg.handlersEnabled && !adminRoute ? handlers.match(method, url.pathname) : {};
    if (hm.active) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // A promoted handler writes what the route's agent could (src/grants.ts), no more. What
          // it was refused is kept for the owner, not held against the visitor: it is code.
          const tx = store.txn(false, false, guardFor(app, route, nreq.user?.id), tripChecks());
          let out: HttpResponse;
          try {
            out = handlers.run(hm.active, nreq, tx);
          } finally {
            if (tx.refusals.length) recordRefusals(db, { id: null, route: route?.match ?? `${method} ${url.pathname}` }, tx.refusals, { flag: false, by: "handler", handler: hm.active.id });
          }
          if (out.status < 500 && tx.commit()) continue; // write conflict: run again on fresh state
          // A false row from code a person promoted is the owner's bug: kept for them (src/tripwires.ts),
          // held against no visitor, and not counted as a model fooled.
          if (tx.tripwires.trips.length) {
            recordTrips(db, { job_id: null, route: route?.match ?? `${method} ${url.pathname}`, by: "handler", client, addr: addrKey(cfg.clientSalt, realIp(req)), model: `handler ${hm.active.id}`, effort: "", level: alerts.current.level, release: serving || null }, tx.tripwires);
          }
          if (ck && out.cache === "public") {
            cachePut(db, ck, out, out.cache_ttl_s ?? 0, route?.stale_ok ? {} : tx.deps);
            if (out.status < 400) learnRoute(url.pathname, route?.stale_ok ? "-" : Object.keys(tx.deps));
          }
          const wrote = !ck && out.status < 400 && tx.dirty;
          if (wrote) await edge.ensure();
          const fresh: Record<string, string> = wrote && !edge.synced ? { "set-cookie": FRESH_COOKIE } : {};
          record(req, session, nreq, "handler", { response: out, ms: Date.now() - t0 });
          return send(res, out, head, { "x-ia-path": "handler", "x-ia-handler": hm.active.id, ...fresh, ...edgeHeaders(res, method, out, route?.stale_ok) });
        } catch (e) {
          log.warn("handler.failed", { id: hm.active.id, error: (e as Error).message });
          break; // fall back to the agent
        }
      }
    }

    // A reflex on what the app's own code handed on (a prefix route it has code for).
    if (reflexed && !reflexEarly && reflexAnswer()) return;

    // 3/4. the agent
    const reject = (status: number, message: string, retryAfter: string) => {
      const r = errorResponse(status, message);
      record(req, session, nreq, "gateway", { response: r, ms: Date.now() - t0 });
      return send(res, r, head, { "retry-after": retryAfter });
    };
    // Out of thinking budget (src/budget.ts): a plain explanation the frontend can show as is,
    // and when to come back. x-ia-path marks it as the app's answer, not a hiccup to retry.
    // The support desk's per-visitor limit (src/support.ts): each ticket is a model run.
    const refuseDesk = (no: Extract<Refused, { why: "desk" }>) => {
      const r: HttpResponse = {
        status: 429,
        content_type: "application/json",
        body: JSON.stringify({
          error: appeal
            ? `You've written to us ${no.n} times in the last hour while blocked. The block runs out on its own; you can write again later.`
            : `You've written to us ${no.n} times in the last hour. Please wait a while before writing again.`,
          desk: { retry_after_s: no.retry_after_s },
        }),
        cache: "none",
      };
      record(req, session, nreq, "desk", { response: r, ms: Date.now() - t0 });
      return send(res, r, head, { "retry-after": String(no.retry_after_s), "x-ia-path": "desk" });
    };
    const refuseBudget = (v: Extract<Verdict, { ok: false }>) => {
      const r: HttpResponse = { status: v.status, content_type: "application/json", body: JSON.stringify({ error: v.message, budget: { scope: v.scope, window: v.window, retry_after_s: v.retry_after_s } }), cache: "none" };
      record(req, session, nreq, "budget", { response: r, ms: Date.now() - t0 });
      return send(res, r, head, { "retry-after": String(v.retry_after_s), "x-ia-path": "budget" });
    };
    if (knobs.shed_load && !adminRoute) return reject(503, "We're very busy. Please try again shortly.", "10");
    // Only join a job that started after the latest write, or a reader could get
    // an answer computed before a write it already saw acknowledged.
    const coalesceKey = ck ? `${ck}:${route?.shared && !decoyable && !copierHere ? "*" : client}:${store.globalEpoch()}` : null;
    const idem = req.headers["idempotency-key"];
    const idemKey = typeof idem === "string" && idem.length <= 200 ? createHash("sha256").update(`${client}|${idem}`).digest("hex") : null;

    // Recent access patterns from nginx + the agent's own record for this visitor: trusted
    // context for spotting abuse (src/access.ts), kept apart from the request. The alert
    // level it runs at is the site's, one higher if this visitor's own traffic looks wrong
    // (and, while the thinking budget is low, the calm one for everyone else).
    // On a route that allows decoys, the agent is told whether this visitor may get one.
    const access = obs.access.context(db, client, null, { user: nreq.user?.id });
    // On a route with trap streets, for a visitor an agent judged to be copying (src/traps.ts):
    // whether this item is one, picked here from a secret the model never sees.
    const copying = trapStreetFor(cfg.clientSalt, route, nreq, access.copying);
    const alert = forRequest(alerts.current, access, { focus: budget.tight });
    const addr = addrKey(cfg.clientSalt, realIp(req));
    // Backpressure and the thinking budget apply to work that would add a job, checked in the
    // transaction that adds it. Joining an identical read already in flight, or retrying a
    // write with the same Idempotency-Key, is free; a new key or a new path is new work,
    // whatever headers it carries.
    const queued = enqueue(db, {
      kind: "http",
      priority: route?.priority ?? 5,
      client,
      route: route?.match ?? `${method} ${url.pathname}`,
      request: adminRoute ? { ...nreq, admin: true } : {
        ...nreq,
        access: { ...access, ...(copying ? { copying } : {}), alert: alert.context, ...(route?.decoys ? { decoy_allowed: decoyable } : {}) },
        // On the support desk: the platform's evidence about whoever wrote the ticket (src/support.ts).
        ...(route?.support ? { desk: deskEvidence(db, client) } : {}),
        ...(appContext ? { app_context: appContext } : {}),
      },
      coalesceKey,
      idemKey,
      sealed,
      level: adminRoute ? "calm" : alert.level,
      addr,
    }, (): Refused | null => {
      if (adminRoute) return null;
      if (depth(db).queued >= cfg.maxQueue) return { why: "queue" };
      if (queuedForClient(db, client) >= cfg.maxQueuedPerClient) return { why: "visitor" };
      if (route?.support) {
        const since = Date.now() - 3_600_000;
        const w = db.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS first FROM jobs WHERE client = ? AND route = ? AND kind = 'http' AND created_at > ?").get(client, route.match, since) as { n: number; first: number | null };
        if (w.n >= (appeal ? APPEALS_PER_HOUR : TICKETS_PER_HOUR)) return { why: "desk", n: w.n, retry_after_s: Math.max(1, Math.ceil(((w.first ?? Date.now()) + 3_600_000 - Date.now()) / 1000)) };
      }
      const v = budget.admit({ client, addr, flagged: alert.context.visitor.length > 0, level: alert.level });
      return v.ok ? null : { why: "budget", v };
    });
    if ("refused" in queued) {
      const no = queued.refused;
      if (no.why === "budget") return refuseBudget(no.v);
      if (no.why === "desk") return refuseDesk(no);
      return no.why === "queue" ? reject(503, "We're very busy. Please try again shortly.", "5") : reject(429, "Too many requests in progress. Wait for one to finish.", "2");
    }
    const { id, reused } = queued;
    // A retried write (same idempotency key) is the same action, not a new one.
    if (!(session && reused && db.prepare("SELECT 1 FROM activity WHERE session = ? AND job_id = ?").get(session, id))) {
      record(req, session, nreq, reused ? "coalesced" : "agent", { jobId: id });
    }

    if (hm.shadow && !reused) {
      // In shadow under the same grant: a write it would be refused shows up before anyone promotes it.
      const tx = store.txn(false, false, guardFor(app, route, nreq.user?.id));
      try {
        shadows.set(id, { handlerId: hm.shadow.id, out: handlers.run(hm.shadow, nreq, tx), at: Date.now() });
      } catch (e) {
        shadows.set(id, { handlerId: hm.shadow.id, out: { error: (e as Error).message }, at: Date.now() });
      }
      if (tx.refusals.length) recordRefusals(db, { id: null, route: route?.match ?? `${method} ${url.pathname}` }, tx.refusals, { flag: false, by: "handler", handler: hm.shadow.id, shadow: true });
    }

    const pref = preferWait(req);
    const waitMs = pref === "async" ? 0 : Math.min(60_000, pref ?? route?.sync_wait_ms ?? knobs.sync_wait_ms);
    let closed = false;
    res.on("close", () => (closed = true));
    const job = await waitFor(id, waitMs);
    if (closed) return; // client left; the job still finishes and its result stays fetchable
    await sendJob(res, job, head, reused ? "coalesced" : "agent", client);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log.error("gateway.error", { error: (e as Error).stack });
      if (!res.headersSent) send(res, errorResponse(500, "Internal error"), false);
      else res.destroy();
    });
  });
  // Keep upstream connections from nginx alive longer than nginx's keepalive_timeout.
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;
  server.requestTimeout = 120_000;

  return {
    server,
    // Re-read restrictions and live canaries now instead of within the second, and build arena
    // cards and the board afresh instead of within 2 s (tests).
    refresh() {
      loadRestrictions();
      canaries.reload(db);
      loadReflexes();
      arenaMemo.clear();
      boardMemo = null;
    },
    async reload() {
      loadApp(cfg.siteDir); // validate first: a site that doesn't load is never recorded as a release
      obs.access.setTraps(robotsTraps(cfg.siteDir));
      await store.migrate(db);
      noteDiskRelease();
      unloadable = null;
      follow(true); // a reload reads the live release again, changed or not
    },
    ready: () => bffReady,
    // The release this gateway runs (src/releases.ts), and a check for a new live one now (tests).
    serving: () => serving,
    follow,
    edge,
    obs,
    alerts,
    budget,
    close() {
      edge.stop();
      obs.stop();
      clearInterval(alertTimer);
      clearInterval(budgetTimer);
      clearInterval(restrictTimer);
      clearInterval(sweepTimer);
      clearInterval(arenaTimer);
      try {
        reflexes.flush(db);
      } catch {}
      clearInterval(poll);
      clearInterval(refresh);
      clearInterval(releaseTimer);
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// ---------- entrypoint ----------

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = openDb(config.dataDir);
  const store = await AppStore.open(config.dataDir, config.siteDir, db);
  const gw = createGateway({ db, store, cfg: config });
  gw.server.listen(config.port, config.host, () => log.info("gateway.listening", { host: config.host, port: config.port }));
  process.on("SIGHUP", () => {
    try {
      void gw.reload().catch((e) => log.error("reload.failed", { error: (e as Error).message }));
    } catch (e) {
      // keep running with the previous config; the message lists every problem
      log.error("reload.failed", { error: (e as Error).message });
    }
  });
  const shutdown = async () => {
    log.info("gateway.stopping");
    gw.server.closeIdleConnections();
    await Promise.race([gw.close(), new Promise((r) => setTimeout(r, 30_000))]);
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
