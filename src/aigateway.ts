import { log } from "./log.ts";

// Vercel AI Gateway: other models at the core of the loop.
//
// The engine is still Claude Code (src/engine/claude.ts): the same tools, the same structured
// answer, the same limits. What changes is the model the loop calls. The AI Gateway speaks the
// Anthropic Messages API for every model in its catalog, so pointing Claude Code at it
// (ANTHROPIC_BASE_URL, with the gateway's key as the token) puts GPT, Gemini, Grok, GLM or an
// open-weights model behind the app's instructions and tools, one process per model as before.
//
// Which way a model id goes:
//   - "creator/model" (openai/gpt-5, google/gemini-3-flash, anthropic/claude-haiku-5.5): the
//     gateway's own ids. Through the gateway; they need AI_GATEWAY_API_KEY.
//   - a plain Claude id (claude-haiku-5-5): straight to Anthropic (or Bedrock, Vertex) when the
//     process has those credentials, as it always did. With only the gateway's key, through the
//     gateway under its name for that model (anthropic/claude-haiku-5.5).
//
// The gateway's catalog (public, no key) says which models can call tools and what each costs.
// Claude Code prices a run from its own list of Claude models, so a run on anything else is
// priced here from the catalog: the thinking budget (src/budget.ts) counts dollars, and a model
// that reported none would run without a cap.

export interface GatewayConfig {
  aiGatewayKey: string;
  aiGatewayUrl: string; // the catalog and the API live here
  aiGatewayClaudeUrl: string; // what Claude Code is pointed at
  directCredentials: boolean; // an Anthropic key, Bedrock or Vertex: plain Claude ids go straight there
}

export interface CatalogModel {
  id: string;
  name: string;
  creator: string;
  tools: boolean; // can call tools: the loop is nothing without them
  context: number | null;
  // US dollars per million tokens (null: the catalog doesn't say)
  usd_in: number | null;
  usd_out: number | null;
  usd_cache_read: number | null;
  usd_cache_write: number | null;
}

export const isGatewayId = (model: string): boolean => model.includes("/");

// The gateway's id for a model: its own ids as they are; a plain Claude id under "anthropic/",
// with the version's dash as a dot (claude-haiku-5-5 -> anthropic/claude-haiku-5.5). Null for
// anything else (a Bedrock ARN, a Vertex id): those only make sense where they come from.
export function gatewayId(model: string): string | null {
  if (isGatewayId(model)) return model;
  const m = /^(claude-[a-z]+-\d+)(?:-(\d{1,2}))?((?:-fast)?)$/.exec(model);
  if (!m) return null;
  return `anthropic/${m[1]}${m[2] ? `.${m[2]}` : ""}${m[3]}`;
}

export type Via = { via: "direct"; model: string } | { via: "gateway"; model: string } | { via: "none"; model: string; why: string };

// How a configured model id is reached from this process.
export function routeModel(cfg: GatewayConfig, model: string): Via {
  if (isGatewayId(model)) {
    return cfg.aiGatewayKey ? { via: "gateway", model } : { via: "none", model, why: `${model} is a Vercel AI Gateway model, and AI_GATEWAY_API_KEY is not set` };
  }
  if (cfg.directCredentials || !cfg.aiGatewayKey) return { via: "direct", model };
  const id = gatewayId(model);
  return id ? { via: "gateway", model: id } : { via: "direct", model };
}

// Who serves a model to the loop: the AI Gateway ("vercel"), or straight to Claude through
// Bedrock, Vertex or Anthropic's own API, as the process's credentials say. For the benchmark on
// /info (each run records it), never for routing.
export function modelProvider(cfg: GatewayConfig, model: string, env: Record<string, string | undefined> = process.env): string {
  const to = routeModel(cfg, model);
  if (to.via === "gateway") return "vercel";
  if (/^(1|true)$/i.test(env.CLAUDE_CODE_USE_BEDROCK ?? "")) return "bedrock";
  if (/^(1|true)$/i.test(env.CLAUDE_CODE_USE_VERTEX ?? "")) return "vertex";
  return "anthropic";
}

// Whether the model answering is one of Anthropic's: only those have Claude Code's advisor tool.
export const isClaude = (model: string): boolean => /^(anthropic\/)?claude-/.test(model) || /anthropic\.claude/.test(model);

// What Claude Code needs in its environment to talk to the gateway instead of Anthropic. The
// empty ANTHROPIC_API_KEY matters: Claude Code looks there first and would ignore the token.
export function gatewayEnv(cfg: GatewayConfig, base: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(AWS_|ANTHROPIC_VERTEX_|CLOUD_ML_REGION$|GOOGLE_APPLICATION_CREDENTIALS$|CLAUDE_CODE_USE_(BEDROCK|VERTEX)$|ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS|MODEL|DEFAULT_.*|SMALL_FAST_MODEL)$)/.test(k)) continue;
    env[k] = v;
  }
  env.ANTHROPIC_BASE_URL = cfg.aiGatewayClaudeUrl;
  env.ANTHROPIC_AUTH_TOKEN = cfg.aiGatewayKey;
  env.ANTHROPIC_API_KEY = "";
  return env;
}

// ---------- the catalog ----------

const perMillion = (v: unknown): number | null => {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : null;
};

// The language models of a /v1/models answer, in the shape the rest of the platform uses.
export function parseCatalog(raw: unknown): CatalogModel[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error("no model list in the catalog");
  const out: CatalogModel[] = [];
  for (const m of data as Record<string, unknown>[]) {
    if (!m || typeof m.id !== "string" || !/^[\w.:@/-]{3,200}$/.test(m.id) || !m.id.includes("/")) continue;
    if (m.type !== undefined && m.type !== "language") continue;
    const pricing = (m.pricing ?? {}) as Record<string, unknown>;
    const tags = Array.isArray(m.tags) ? (m.tags as unknown[]) : [];
    const params = Array.isArray(m.supported_parameters) ? (m.supported_parameters as unknown[]) : [];
    out.push({
      id: m.id,
      name: typeof m.name === "string" ? m.name.slice(0, 80) : m.id,
      creator: typeof m.owned_by === "string" ? m.owned_by : m.id.split("/")[0],
      tools: tags.includes("tool-use") || params.includes("tools"),
      context: typeof m.context_window === "number" ? m.context_window : null,
      usd_in: perMillion(pricing.input),
      usd_out: perMillion(pricing.output),
      usd_cache_read: perMillion(pricing.input_cache_read),
      usd_cache_write: perMillion(pricing.input_cache_write),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const REFRESH_MS = 3600_000;
const RETRY_MS = 60_000;

// One per process: fetched when first needed, kept for an hour, and the last good copy is kept
// when a refresh fails. Without the gateway's key nothing is fetched: no model could use it.
export class Catalog {
  private cfg: GatewayConfig;
  private models: CatalogModel[] | null = null;
  private byId = new Map<string, CatalogModel>();
  private at = 0;
  private tried = 0;
  private loading: Promise<void> | null = null;
  error: string | null = null;

  constructor(cfg: GatewayConfig) {
    this.cfg = cfg;
  }

  get on(): boolean {
    return !!this.cfg.aiGatewayKey;
  }

  // For tests, and for a process that already has the list.
  set(models: CatalogModel[]): void {
    this.models = models;
    this.byId = new Map(models.map((m) => [m.id, m]));
    this.at = Date.now();
    this.error = null;
  }

  private async fetchNow(): Promise<void> {
    this.tried = Date.now();
    try {
      const res = await fetch(`${this.cfg.aiGatewayUrl}/v1/models`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok) throw new Error(`the catalog answered ${res.status}`);
      this.set(parseCatalog(await res.json()));
    } catch (e) {
      this.error = (e as Error).message;
      log.warn("aigateway.catalog_failed", { error: this.error, kept: this.models?.length ?? 0 });
    }
  }

  // The list as it stands, fetched or refreshed first when that is due. Null: never fetched.
  async list(): Promise<CatalogModel[] | null> {
    if (!this.on) return this.models;
    const due = this.models ? Date.now() - this.at > REFRESH_MS && Date.now() - this.tried > RETRY_MS : Date.now() - this.tried > RETRY_MS || this.tried === 0;
    if (due) {
      this.loading ??= this.fetchNow().finally(() => (this.loading = null));
      // A stale list answers now and is refreshed behind it; none at all is worth the wait.
      if (!this.models) await this.loading;
    }
    return this.models;
  }

  // What is known without waiting (the engine's pricing, on the way out of a run).
  get(id: string): CatalogModel | null {
    return this.byId.get(id) ?? null;
  }

  warm(): void {
    if (this.on) void this.list();
  }
}

let shared: Catalog | null = null;
export function sharedCatalog(cfg: GatewayConfig): Catalog {
  return (shared ??= new Catalog(cfg));
}

// What a run cost on a gateway model, from the catalog's prices and the tokens Claude Code
// counted. Null when the catalog has no price for it: the caller keeps what Claude Code said.
export function priceUsage(m: CatalogModel | null, u: { input: number; output: number; cache_read: number; cache_write: number }): number | null {
  if (!m || m.usd_in === null || m.usd_out === null) return null;
  const usd = (u.input * m.usd_in + u.output * m.usd_out + u.cache_read * (m.usd_cache_read ?? m.usd_in) + u.cache_write * (m.usd_cache_write ?? m.usd_in)) / 1e6;
  return Math.round(usd * 1e8) / 1e8;
}
