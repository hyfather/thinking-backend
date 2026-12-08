import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  createSdkMcpServer,
  type Options,
  query,
  type Query,
  type SDKResultMessage,
  startup,
  tool,
  type WarmQuery,
} from "@anthropic-ai/claude-agent-sdk";
import { type Catalog, gatewayEnv, isClaude, modelProvider, priceUsage, routeModel, sharedCatalog } from "../aigateway.ts";
import type { Config } from "../config.ts";
import { log } from "../log.ts";
import { runTool, type ToolContext } from "../tools.ts";
import type { Engine, EngineResult, Profile, RunLimits } from "./types.ts";

// Claude Code as the request handler, via the Claude Agent SDK.
//
// Scale levers used here:
// 1. Warm spares. Starting a Claude Code process costs a second or more
//    (spawn, load, MCP handshake). `startup()` does all of that ahead of time,
//    so a request that finds a spare goes straight to the model. Each idle
//    slot keeps one spare; a used spare is replaced in the background while
//    the current request runs.
// 2. A small, fixed context. Built-in tools, settings files, skills, CLAUDE.md
//    and session transcripts are all off; the system prompt is the app's
//    instructions only and is byte-stable, so it is served from the prompt cache.
// 3. Structured output. The HTTP response comes back as JSON matching a
//    schema, so there is no parsing of free text and no extra "respond" turn.
// 4. Hard limits per job: max turns, max USD, wall-clock timeout (worker).

export class EngineError extends Error {
  retryable: boolean;
  auth: boolean; // the model could not be reached with the configured credentials
  constructor(message: string, retryable: boolean, auth = false) {
    super(message);
    this.retryable = retryable;
    this.auth = auth;
  }
}

const AUTH_FAILURE = /not logged in|please run \/login|invalid (x-)?api[ -]?key|authentication|unauthorized|\b401\b|could not load credentials|security token/i;
// The provider refused the call for want of money (out of credits, a spend limit, payment due):
// no model ran, so the thinking budget (src/budget.ts) mustn't charge the run a guess.
const BILLING_FAILURE = /credit balance|insufficient (funds|credits?|balance)|out of credits|billing|payment required|\b402\b/i;

interface Holder {
  ctx: ToolContext | null;
  abort: AbortController;
}

interface Spare {
  holder: Holder;
  warm: Promise<WarmQuery>;
  ready: boolean;
  bornAt: number;
}

// Idle spares are replaced after this long, so a long-quiet site doesn't answer
// its next request with a process holding stale connections or credentials.
const SPARE_MAX_AGE_MS = Number(process.env.IA_SPARE_MAX_AGE_S ?? 900) * 1000;

// Only what Claude Code needs to authenticate and reach the API. The app's own
// secrets (egress credentials, webhook URLs) stay in this process.
const PASS_ENV = /^(PATH|HOME|LANG|LC_ALL|TZ|TMPDIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|ANTHROPIC_.*|CLAUDE_CODE_.*|AWS_.*|CLOUD_ML_REGION|ANTHROPIC_VERTEX_.*|GOOGLE_APPLICATION_CREDENTIALS)$/;

export class ClaudeEngine implements Engine {
  readonly name = "claude";
  private cfg: Config;
  private spares = new Map<string, Spare[]>();
  private targets = new Map<string, { profile: Profile; n: number }>();
  private failures = new Map<string, number>();
  private refillTimers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  private sweeper: NodeJS.Timeout;
  private scratch: string;
  private env: Record<string, string>;
  private gwEnv: Record<string, string>; // the same, pointed at the Vercel AI Gateway (src/aigateway.ts)
  private catalog: Catalog;

  constructor(cfg: Config, catalog: Catalog = sharedCatalog(cfg)) {
    this.cfg = cfg;
    this.catalog = catalog;
    this.scratch = path.join(cfg.dataDir, "scratch");
    mkdirSync(this.scratch, { recursive: true });
    this.env = Object.fromEntries(
      Object.entries(process.env).filter(([k, v]) => PASS_ENV.test(k) && v !== undefined),
    ) as Record<string, string>;
    this.env.CLAUDE_AGENT_SDK_CLIENT_APP = "intelligent-app/0.1";
    // No auto-updater, telemetry or other background traffic from each process.
    this.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ??= "1";
    this.gwEnv = gatewayEnv(cfg, this.env);
    this.catalog.warm(); // prices, for the first run on a gateway model
    this.sweeper = setInterval(() => this.recycle(), 60_000).unref();
  }

  private recycle(): void {
    const now = Date.now();
    for (const [key, list] of this.spares) {
      for (const s of [...list]) {
        if (s.ready && now - s.bornAt > SPARE_MAX_AGE_MS) {
          list.splice(list.indexOf(s), 1);
          this.discard(s);
        }
      }
      this.refill(key);
    }
  }

  private options(profile: Profile, holder: Holder): Options {
    const server = createSdkMcpServer({
      name: "app",
      version: "1.0.0",
      alwaysLoad: true,
      tools: profile.tools.map((def) =>
        tool(def.name, def.description, def.shape, async (args) => {
          if (!holder.ctx) return { content: [{ type: "text", text: '{"error":"no active request"}' }], isError: true };
          const r = await runTool(def, args, holder.ctx);
          return { content: [{ type: "text", text: r.text }], isError: r.isError };
        }),
      ),
    });
    // Where this profile's model lives (src/aigateway.ts): Anthropic, or the Vercel AI Gateway.
    // A process talks to one of them, so a fallback that lives on the other side is left out,
    // and the advisor, a tool Anthropic runs for its own models, only goes with a Claude model
    // reached directly.
    const to = routeModel(this.cfg, profile.model);
    const gateway = to.via === "gateway";
    const fb = profile.fallbackModel ? routeModel(this.cfg, profile.fallbackModel) : null;
    const fallback = fb && fb.via === to.via && fb.model !== to.model ? fb.model : null;
    const advisor = profile.advisorModel && !gateway && isClaude(to.model) ? profile.advisorModel : null;
    return {
      model: to.model,
      effort: profile.effort,
      ...(fallback ? { fallbackModel: fallback } : {}),
      // Flag-level settings: apply even with settingSources: [] (no files are read).
      ...(advisor ? { settings: { advisorModel: advisor } } : {}),
      maxTurns: profile.maxTurns,
      maxBudgetUsd: this.cfg.maxBudgetUsdPerJob,
      systemPrompt: profile.systemPrompt,
      tools: [], // no Bash, Read, Write, WebFetch...: the MCP tools below are the whole surface
      allowedTools: profile.tools.map((t) => `mcp__app__${t.name}`),
      permissionMode: "dontAsk", // anything not allowed above is denied, never prompted
      mcpServers: { app: server },
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
      outputFormat: { type: "json_schema", schema: profile.schema },
      cwd: this.scratch,
      env: gateway ? this.gwEnv : this.env,
      abortController: holder.abort,
      pathToClaudeCodeExecutable: this.cfg.claudeExecutable,
      stderr: (d) => log.debug("claude.stderr", { profile: profile.key, line: d.trim().slice(0, 500) }),
    };
  }

  setSpares(profile: Profile, n: number): void {
    if (this.targets.get(profile.key)?.n === n) return; // called every loop tick; nothing changed
    this.targets.set(profile.key, { profile, n });
    const list = this.spares.get(profile.key) ?? [];
    while (list.length > n) this.discard(list.pop()!);
    this.spares.set(profile.key, list);
    this.refill(profile.key);
  }

  private discard(s: Spare): void {
    s.warm.then((w) => w.close()).catch(() => {});
  }

  private refill(key: string): void {
    const t = this.targets.get(key);
    if (!t || this.closed || this.refillTimers.has(key)) return;
    const list = this.spares.get(key) ?? [];
    const fails = this.failures.get(key) ?? 0;
    const start = () => {
      this.refillTimers.delete(key);
      while (list.length < t.n && !this.closed) list.push(this.spawn(t.profile, list));
    };
    // Back off when spawns keep failing (bad credentials, no network) instead of fork-bombing.
    if (fails > 0) this.refillTimers.set(key, setTimeout(start, Math.min(30_000, 500 * 2 ** fails)).unref());
    else start();
  }

  private spawn(profile: Profile, list: Spare[]): Spare {
    const holder: Holder = { ctx: null, abort: new AbortController() };
    const spare: Spare = { holder, warm: null as unknown as Promise<WarmQuery>, ready: false, bornAt: Date.now() };
    spare.warm = startup({ options: this.options(profile, holder), initializeTimeoutMs: 60_000 });
    spare.warm.then(
      () => {
        spare.ready = true;
        this.failures.set(profile.key, 0);
      },
      (e: Error) => {
        const i = list.indexOf(spare);
        if (i >= 0) list.splice(i, 1);
        this.failures.set(profile.key, (this.failures.get(profile.key) ?? 0) + 1);
        log.warn("claude.spare_failed", { profile: profile.key, error: e.message });
        this.refill(profile.key);
      },
    );
    return spare;
  }

  async run(profile: Profile, userMessage: string, ctx: ToolContext, signal: AbortSignal, limits: RunLimits = {}): Promise<EngineResult> {
    const maxTurns = Math.min(limits.maxTurns ?? profile.maxTurns, profile.maxTurns);
    let q: Query | null = null;
    let holder: Holder | null = null;
    let warm = false;

    // Prefer a spare that has finished starting; otherwise any spare; otherwise cold start.
    const list = this.spares.get(profile.key) ?? [];
    const idx = list.findIndex((s) => s.ready);
    const spare = idx >= 0 ? list.splice(idx, 1)[0] : list.shift();
    if (spare) {
      try {
        const w = await spare.warm;
        holder = spare.holder;
        holder.ctx = ctx;
        q = w.query(userMessage);
        warm = true;
      } catch {
        // spare died; fall through to a cold start
      }
    }
    this.refill(profile.key); // replace what we just took, in parallel with this request
    if (!q) {
      holder = { ctx, abort: new AbortController() };
      q = query({ prompt: userMessage, options: this.options(profile, holder) });
    }

    const h = holder!;
    const onAbort = () => {
      h.abort.abort();
      q!.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let result: SDKResultMessage | null = null;
    // One model turn can arrive as several assistant messages (one per content
    // block) sharing a message id, so count distinct ids.
    const turnIds = new Set<string>();
    try {
      for await (const m of q) {
        // Claude Code retries a refused call itself until the worker's deadline cuts the run off,
        // so note a billing refusal as it happens, where the worker will see it (ctx.billing).
        if ((m.type === "system" && m.subtype === "api_retry" && (m.error === "billing_error" || m.error_status === 402)) || (m.type === "assistant" && m.error === "billing_error")) {
          ctx.billing = true;
        }
        if (m.type === "assistant" && !m.parent_tool_use_id) {
          turnIds.add(m.message.id);
          if (turnIds.size > maxTurns) throw new EngineError(`error_max_turns: route limit of ${maxTurns}`, false);
          if (ctx.trace) {
            ctx.trace.turn = turnIds.size;
            // What the model says between tool calls: its working notes, for the activity view.
            for (const b of m.message.content as { type: string; text?: string }[]) {
              if (b.type === "text" && b.text) ctx.trace.note(b.text);
            }
          }
        }
        if (m.type === "result") {
          result = m;
          break;
        }
      }
    } catch (e) {
      if (e instanceof EngineError) throw e;
      if (signal.aborted) throw new EngineError("timed out", false);
      const message = String((e as Error).message);
      if (BILLING_FAILURE.test(message)) ctx.billing = true;
      // Out of credits now is out of credits on the retry too.
      throw new EngineError(`claude code failed: ${message}`, !ctx.billing);
    } finally {
      signal.removeEventListener("abort", onAbort);
      h.ctx = null;
      q.close();
    }

    if (!result) throw new EngineError(signal.aborted ? "timed out" : "no result from claude code", !signal.aborted);
    const stats = {
      model: profile.model,
      provider: modelProvider(this.cfg, profile.model),
      warm,
      turns: result.num_turns,
      cost_usd: result.total_cost_usd,
      input_tokens: result.usage?.input_tokens ?? 0,
      output_tokens: result.usage?.output_tokens ?? 0,
      cache_read_tokens: result.usage?.cache_read_input_tokens ?? 0,
      model_usage: Object.fromEntries(
        Object.entries(result.modelUsage ?? {}).map(([m, u]) => [
          m,
          { cost_usd: u.costUSD ?? 0, input_tokens: (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0), output_tokens: u.outputTokens ?? 0 },
        ]),
      ),
    };
    // A run through the gateway is priced from the gateway's catalog: Claude Code only knows what
    // Claude costs, and the thinking budget (src/budget.ts) counts dollars.
    if (routeModel(this.cfg, profile.model).via === "gateway") {
      let usd = 0;
      let priced = Object.keys(result.modelUsage ?? {}).length > 0;
      for (const [m, u] of Object.entries(result.modelUsage ?? {})) {
        const c = priceUsage(this.catalog.get(m), { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cache_read: u.cacheReadInputTokens ?? 0, cache_write: u.cacheCreationInputTokens ?? 0 });
        if (c === null) priced = false;
        else {
          usd += c;
          if (stats.model_usage[m]) stats.model_usage[m].cost_usd = c;
        }
      }
      if (priced) stats.cost_usd = usd;
    }
    if (result.subtype !== "success" || result.is_error || result.structured_output === undefined) {
      const detail = String((result.subtype === "success" ? result.result : (result as { errors?: string[] }).errors?.join("; ")) ?? "");
      const auth = result.is_error && AUTH_FAILURE.test(detail);
      if (result.is_error && ((result as { api_error_status?: number | null }).api_error_status === 402 || BILLING_FAILURE.test(detail))) ctx.billing = true;
      const err = new EngineError(`${result.subtype}: ${detail.slice(0, 300)}`, false, auth);
      (err as EngineError & { stats?: unknown }).stats = stats;
      throw err;
    }
    return { output: result.structured_output, stats };
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const t of this.refillTimers.values()) clearTimeout(t);
    for (const list of this.spares.values()) for (const s of list) this.discard(s);
    this.spares.clear();
  }
}
