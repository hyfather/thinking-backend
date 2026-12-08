import { z } from "zod";
import { type Catalog, type CatalogModel, type GatewayConfig, routeModel } from "./aigateway.ts";
import type { AppConfig } from "./config.ts";
import { type DB, event, tx } from "./db.ts";
import type { Profile } from "./engine/types.ts";
import type { ToolDef } from "./tools.ts";

// The owner's hand on which model runs the loop.
//
// site/models.json says which model answers at each alert level, and it ships with a release.
// This is the same choice made at runtime, from a page (/admin): four slots, each either the
// file's model or one the owner picked, kept in the platform's database and followed by both
// processes within two seconds. With a Vercel AI Gateway key (src/aigateway.ts) a pick can be
// any model in the gateway's catalog, whoever makes it.
//
// The change itself is a request like any other: it goes in the queue and a model reads it. The
// owner can click four ids or write "put calm traffic on the cheapest OpenAI model that can call
// tools"; either way the model works out what is meant, looks the ids up, and makes the change
// with a tool. A route in site/app.json with "admin": true is that request's route (the quiz:
// POST /api/control/models; not under /api/admin, which robots.txt lists as a place to stay out
// of and decoys hand out fake tokens for: a decoy's "admin token" tried here trips its canary).
//
// What the platform guarantees, whatever the model reading the request does:
//   - only a request carrying the owner's key (IA_ADMIN_TOKEN) is ever queued on an admin route:
//     the gateway checks it before anything else, and the key never reaches a model
//   - that run gets two tools, list_models and set_models, and nothing else: no database, no
//     visitors, no knobs. The request agents that read the internet's traffic never have either
//   - it runs on the ops model site/models.json names, never on a pick: an owner who picked a
//     model that can't do the job can still pick another
//   - a new model is tried before it goes live: one real run through the same engine that must
//     call a tool and return a structured answer. One that can't is refused
//   - a pick the process can't reach (a gateway model with no gateway key), one the catalog
//     doesn't have, or one that can't call tools is refused
//   - nothing changes unless the run answers below 400; every change is kept, with who and why
//   - `ia models reset` puts everything back on the file's models, with no model involved

export const SLOTS = ["default", "elevated", "attack", "ops"] as const;
export type Slot = (typeof SLOTS)[number];
// A slot holds one model, or several that take turns: requests in that slot go to each in
// order (round robin, src/worker.ts), so every one of them gets enough traffic to be measured
// against the others (the benchmark on /info). Stored as a string for one, a list for several.
export type Pick = string | string[];
export type Picks = Partial<Record<Slot, Pick>>;
export const MAX_PER_SLOT = 6;
// A slot's models in turn order: [] when it has no pick.
export const pickList = (v: Pick | null | undefined): string[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const asPick = (list: string[]): Pick | undefined => (list.length === 0 ? undefined : list.length === 1 ? list[0] : list);
// The model a slot leads with: what the rest of the platform reads as "the slot's model".
export const pickHead = (v: Pick | null | undefined): string | undefined => pickList(v)[0];
export const samePick = (a: Pick | null | undefined, b: Pick | null | undefined): boolean => JSON.stringify(pickList(a)) === JSON.stringify(pickList(b));
export const SLOT_HELP: Record<Slot, string> = {
  default: "every request while the site is calm",
  elevated: "every request while the alert level is elevated",
  attack: "every request while the site is under attack, and requests a smaller model handed up",
  ops: "the operations agent that watches the metrics",
};

const MODEL_ID = /^[\w.:@/\[\]-]{3,200}$/;

export const adminOn = (app: AppConfig): boolean => app.routes.some((r) => r.admin === true);
export const isAdminRoute = (app: AppConfig, match: string | null | undefined): boolean => !!match && app.routes.some((r) => r.match === match && r.admin === true);

// ---------- what is stored ----------

export interface Stored {
  version: number;
  picks: Picks;
  updated_at: number | null;
  updated_by: string | null;
}

function cleanPicks(v: unknown): Picks {
  const out: Picks = {};
  if (!v || typeof v !== "object") return out;
  for (const s of SLOTS) {
    const m = (v as Record<string, unknown>)[s];
    const list = (Array.isArray(m) ? m : [m]).filter((x): x is string => typeof x === "string" && MODEL_ID.test(x));
    const p = asPick([...new Set(list)].slice(0, MAX_PER_SLOT));
    if (p) out[s] = p;
  }
  return out;
}

export function readPicks(db: DB): Stored {
  const r = db.prepare("SELECT picks, version, updated_at, updated_by FROM model_config WHERE id = 1").get() as { picks: string; version: number; updated_at: number; updated_by: string } | undefined;
  if (!r) return { version: 0, picks: {}, updated_at: null, updated_by: null };
  let picks: Picks = {};
  try {
    picks = cleanPicks(JSON.parse(r.picks));
  } catch {
    /* unreadable: the file's models */
  }
  return { version: r.version, picks, updated_at: r.updated_at, updated_by: r.updated_by };
}

export const picksVersion = (db: DB): number => (db.prepare("SELECT version FROM model_config WHERE id = 1").get() as { version: number } | undefined)?.version ?? 0;

export interface ProbeResult {
  model: string;
  ok: boolean;
  ms: number;
  usd: number;
  error?: string;
}

export function writePicks(db: DB, picks: Picks, o: { by: string; job_id?: string | null; note?: string; probes?: ProbeResult[] }): Stored {
  const next = cleanPicks(picks);
  return tx(db, () => {
    const before = readPicks(db);
    const now = Date.now();
    db.prepare(
      "INSERT INTO model_config (id, picks, version, updated_at, updated_by) VALUES (1, ?, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET picks = excluded.picks, version = model_config.version + 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    ).run(JSON.stringify(next), now, o.by);
    db.prepare("INSERT INTO model_changes (at, by, job_id, before, after, note, probes) VALUES (?, ?, ?, ?, ?, ?, ?)").run(now, o.by, o.job_id ?? null, JSON.stringify(before.picks), JSON.stringify(next), (o.note ?? "").slice(0, 300), JSON.stringify(o.probes ?? []));
    event(db, "warn", "models.changed", { by: o.by, from: before.picks, to: next, ...(o.note ? { note: o.note.slice(0, 300) } : {}) });
    return readPicks(db);
  });
}

export function changes(db: DB, limit = 10) {
  const rows = db.prepare("SELECT at, by, job_id, before, after, note, probes FROM model_changes ORDER BY id DESC LIMIT ?").all(limit) as { at: number; by: string; job_id: string | null; before: string; after: string; note: string; probes: string }[];
  const j = (s: string, d: unknown) => {
    try {
      return JSON.parse(s);
    } catch {
      return d;
    }
  };
  return rows.map((r) => ({ at: new Date(r.at).toISOString(), by: r.by.startsWith("admin:") ? "admin" : r.by, job: r.job_id, before: cleanPicks(j(r.before, {})), after: cleanPicks(j(r.after, {})), note: r.note, probes: j(r.probes, []) as ProbeResult[] }));
}

// ---------- the picks over a release's settings ----------

// The app as it runs: the release's settings (site/models.json) with the owner's picks on top.
// A slot's first model stands in for it everywhere a single model is read; a slot with several
// also goes in app.rotation, which the worker takes turns over. A fallback that would equal the
// model it stands behind is dropped (Claude Code refuses that).
export function applyPicks(base: AppConfig, picks: Picks): AppConfig {
  if (!SLOTS.some((s) => picks[s])) return base;
  const app = structuredClone(base);
  for (const s of SLOTS) {
    const list = pickList(picks[s]);
    if (list.length > 1) (app.rotation ??= {})[s] = list;
  }
  const head = (s: Slot) => pickHead(picks[s]);
  if (head("default")) {
    app.model = head("default")!;
    if (app.fallback_model === app.model) app.fallback_model = null;
  }
  if (head("ops")) {
    app.ops_model = head("ops")!;
    if (app.ops_fallback_model === app.ops_model) app.ops_fallback_model = null;
  }
  for (const l of ["elevated", "attack"] as const) {
    const m = head(l);
    if (!m) continue;
    app.levels ??= {};
    const blk = { ...(app.levels[l] ?? {}), model: m };
    if (blk.fallback_model === m) blk.fallback_model = null;
    app.levels[l] = blk;
  }
  return app;
}

// Every model the site runs, as it runs (the release's settings with the owner's picks on top):
// each slot's, every model a slot takes turns over, and a route's own. The inspector offers these
// to run a request again on (the gateway's ?_ia_model=), and nothing else: a visitor can't send a
// request to a model the owner didn't put to work. In the order the slots come, each once.
export function modelChoices(app: AppConfig): { model: string; slots: string[] }[] {
  const out = new Map<string, Set<string>>();
  const add = (m: string | null | undefined, slot: string) => {
    if (m && MODEL_ID.test(m)) (out.get(m) ?? out.set(m, new Set()).get(m)!).add(slot);
  };
  const levelModel = (l: "elevated" | "attack") => app.levels?.[l]?.model ?? app.model;
  for (const s of SLOTS) {
    const head = s === "default" ? app.model : s === "ops" ? app.ops_model : levelModel(s);
    for (const m of app.rotation?.[s] ?? [head]) add(m, s);
  }
  for (const r of app.routes) if (!r.admin && r.model) add(r.model, r.match);
  return [...out].map(([model, slots]) => ({ model, slots: [...slots] }));
}

// What a slot runs in the file: a level the file doesn't set up runs the calm model.
export function fileModel(base: AppConfig, slot: Slot): string {
  if (slot === "ops") return base.ops_model;
  if (slot === "default") return base.model;
  return base.levels?.[slot]?.model ?? base.model;
}

export interface SlotModel {
  model: string;
  via: "anthropic" | "vercel-ai-gateway" | "unreachable";
  sent_as: string;
  problem?: string;
}

export interface SlotView {
  slot: Slot;
  runs: string; // what it is for
  model: string; // the first of `models`
  models: SlotModel[]; // every model the slot takes turns over, in order: one unless the owner picked several
  set_by: "admin" | "file";
  file_model: string; // what site/models.json says
  via: "anthropic" | "vercel-ai-gateway" | "unreachable";
  sent_as: string; // the id the engine sends
  problem?: string;
}

export function slotViews(base: AppConfig, picks: Picks, cfg: GatewayConfig): SlotView[] {
  const reach = (model: string): SlotModel => {
    const r = routeModel(cfg, model);
    return { model, via: r.via === "gateway" ? "vercel-ai-gateway" : r.via === "direct" ? "anthropic" : "unreachable", sent_as: r.model, ...(r.via === "none" ? { problem: r.why } : {}) };
  };
  return SLOTS.map((slot) => {
    const list = pickList(picks[slot]);
    const models = (list.length ? list : [fileModel(base, slot)]).map(reach);
    const bad = models.find((m) => m.problem);
    return {
      slot,
      runs: SLOT_HELP[slot],
      model: models[0].model,
      models,
      set_by: list.length ? "admin" : "file",
      file_model: fileModel(base, slot),
      via: models[0].via,
      sent_as: models[0].sent_as,
      ...(bad ? { problem: models.length > 1 ? `${bad.model}: ${bad.problem}` : bad.problem } : {}),
    };
  });
}

// ---------- may this model be picked ----------

const near = (list: CatalogModel[], id: string): string[] => {
  const words = id.toLowerCase().split(/[/.\-_:]+/).filter((w) => w.length > 2);
  return list
    .map((m) => ({ id: m.id, n: words.filter((w) => m.id.toLowerCase().includes(w)).length + (m.tools ? 0.5 : 0) }))
    .filter((x) => x.n >= 1)
    .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id))
    .slice(0, 5)
    .map((x) => x.id);
};

// Why a model can't be picked, before it is tried; null when nothing rules it out. `list`: the
// gateway's catalog when this process has it.
export function pickProblem(cfg: GatewayConfig, list: CatalogModel[] | null, model: string): string | null {
  if (!MODEL_ID.test(model)) return `"${model.slice(0, 60)}" is not a model id`;
  const r = routeModel(cfg, model);
  if (r.via === "none") return r.why;
  if (r.via !== "gateway" || !list) return null;
  const m = list.find((x) => x.id === r.model);
  if (!m) {
    const like = near(list, r.model);
    return `the AI Gateway has no model "${r.model}"${like.length ? ` (close: ${like.join(", ")})` : ""}`;
  }
  if (!m.tools) return `${m.id} can't call tools, and the loop is its tools`;
  return null;
}

// ---------- what the model reading the admin request is shown: <admin_context> ----------

export function adminContext(base: AppConfig, stored: Stored, cfg: GatewayConfig & { engine: string }, catalog: Catalog, list: CatalogModel[] | null) {
  return {
    slots: slotViews(base, stored.picks, cfg).map(({ runs, ...s }) => ({ ...s, runs })),
    last_changed: stored.updated_at ? new Date(stored.updated_at).toISOString() : null,
    ai_gateway: {
      key_configured: !!cfg.aiGatewayKey,
      catalog_models: list ? list.length : null,
      ...(catalog.error && !list ? { catalog_error: catalog.error } : {}),
    },
    anthropic_credentials: cfg.directCredentials,
    engine: cfg.engine,
  };
}

// ---------- the run ----------

export interface AdminRun {
  // What set_models staged: the whole set of picks after the change. Applied when the run answers
  // below 400.
  change?: { picks: Picks; note: string; probes: ProbeResult[] };
  current: Picks;
  usd: number; // what the trial runs cost: charged with the run
  probe: (model: string) => Promise<ProbeResult>;
  catalog: Catalog;
  base: AppConfig;
}

const adminOnly = (c: { admin?: AdminRun }) => (c.admin ? null : { error: "only on the admin route" });

const round = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);

const listModels: ToolDef = {
  name: "list_models",
  description:
    "Search the Vercel AI Gateway's catalog of language models: ids, who makes them, whether they can call tools (the loop needs that), context size, and price in US dollars per million tokens. `query` matches any part of an id or name (\"gpt-5\", \"gemini\", \"claude-haiku\"), `creator` the part before the slash (openai, google, anthropic, xai, zai...). Sorted by id, or cheapest first with sort: \"price\". Use it to find the exact id before set_models; never guess one.",
  shape: {
    query: z.string().max(80).optional(),
    creator: z.string().max(40).optional(),
    tools_only: z.boolean().optional().describe("Default true: only models that can call tools"),
    sort: z.enum(["id", "price"]).optional(),
    limit: z.number().int().min(1).max(100).optional().describe("Default 40"),
  },
  run: async (a, c) => {
    const no = adminOnly(c);
    if (no) return no;
    const cat = c.admin!.catalog;
    if (!cat.on) return { error: "AI_GATEWAY_API_KEY is not set on this backend, so no gateway model can run. Plain Claude ids (claude-haiku-5-5) still can." };
    const list = await cat.list();
    if (!list) return { error: `the catalog can't be read right now: ${cat.error ?? "no answer"}` };
    const q = (a.query ?? "").toLowerCase();
    const who = (a.creator ?? "").toLowerCase();
    let found = list.filter((m) => (a.tools_only === false || m.tools) && (!q || m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)) && (!who || m.creator.toLowerCase() === who || m.id.toLowerCase().startsWith(`${who}/`)));
    if (a.sort === "price") found = [...found].sort((x, y) => (x.usd_in ?? Infinity) + (x.usd_out ?? Infinity) - ((y.usd_in ?? Infinity) + (y.usd_out ?? Infinity)));
    const limit = a.limit ?? 40;
    return {
      matched: found.length,
      models: found.slice(0, limit).map((m) => ({ id: m.id, name: m.name, tools: m.tools, context: m.context, usd_per_million_in: round(m.usd_in), usd_per_million_out: round(m.usd_out) })),
      ...(found.length > limit ? { note: `showing ${limit}; narrow the query for the rest` } : {}),
    };
  },
};

const pick = z.union([z.string().min(3).max(200), z.array(z.string().min(3).max(200)).min(1).max(MAX_PER_SLOT), z.null()]).optional();

const setModels: ToolDef = {
  name: "set_models",
  description:
    `Change which model runs the loop. Each slot takes a model id, a list of up to ${MAX_PER_SLOT} ids that take turns (round robin: each request in that slot goes to the next one, so all of them are measured on the same traffic), or null to go back to what site/models.json says; a slot you leave out stays as it is. A list replaces the slot's models: to add one, give the ones it runs now and the new one. Ids: a Vercel AI Gateway id as list_models gives it (openai/gpt-5, anthropic/claude-haiku-5.5), or a plain Claude id (claude-haiku-5-5). Before anything changes the platform tries every model that is new: one real run that has to call a tool and return a structured answer, a few seconds each. If any pick is refused or fails its trial, nothing changes and the error says which and why. The change goes live when you answer with a status below 400, within about two seconds.`,
  shape: {
    default: pick.describe(SLOT_HELP.default),
    elevated: pick.describe(SLOT_HELP.elevated),
    attack: pick.describe(SLOT_HELP.attack),
    ops: pick.describe(SLOT_HELP.ops),
    note: z.string().min(3).max(300).describe("One factual line for the change log: what was asked for"),
  },
  run: async (a, c) => {
    const no = adminOnly(c);
    if (no) return no;
    const run = c.admin!;
    const next: Picks = { ...(run.change?.picks ?? run.current) };
    const asked: Slot[] = [];
    for (const s of SLOTS) {
      const v = a[s] as string | string[] | null | undefined;
      if (v === undefined) continue;
      asked.push(s);
      const list = [...new Set(pickList(v).map((m) => m.trim()))];
      if (!list.length || (list.length === 1 && list[0] === fileModel(run.base, s))) delete next[s];
      else next[s] = asPick(list);
    }
    if (!asked.length) return { error: `name at least one slot: ${SLOTS.join(", ")}` };
    const list = run.catalog.on ? await run.catalog.list() : null;
    const problems: string[] = [];
    for (const s of asked) {
      for (const m of pickList(next[s])) {
        const why = pickProblem(c.cfg, list, m);
        if (why) problems.push(`${s}: ${why}`);
      }
    }
    if (problems.length) return { error: `nothing changed. ${problems.join("; ")}` };
    // Tried before it goes live: every model that isn't already running a slot.
    const running = new Set(SLOTS.flatMap((s) => (run.current[s] ? pickList(run.current[s]) : [fileModel(run.base, s)])));
    const fresh = [...new Set(asked.flatMap((s) => pickList(next[s])).filter((m) => !running.has(m)))];
    const done = new Map((run.change?.probes ?? []).filter((p) => p.ok).map((p) => [p.model, p]));
    const probes = await Promise.all(fresh.map((m) => done.get(m) ?? run.probe(m)));
    const failed = probes.filter((p) => !p.ok);
    if (failed.length) return { error: `nothing changed. ${failed.map((p) => `${p.model} failed its trial run: ${p.error ?? "no answer"}`).join("; ")}`, trials: probes };
    run.change = { picks: next, note: String(a.note).replace(/\s+/g, " ").trim(), probes };
    return {
      ok: true,
      note: "goes live when you answer with a status below 400",
      will_run: Object.fromEntries(SLOTS.map((s) => [s, next[s] ?? fileModel(run.base, s)])), // a list: they take turns
      trials: probes.map((p) => ({ model: p.model, ok: p.ok, ms: p.ms })),
    };
  },
};

export const ADMIN_TOOLS: ToolDef[] = [listModels, setModels];

// ---------- the trial run ----------

export const PROBE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["code"],
  properties: { code: { type: "string", description: "The code the check tool returned" } },
} as const;

// A profile for one trial of one model: it must call the tool to learn the code, and give the
// code back as its structured answer. Both are what every request to the loop needs of a model.
export function probeProfile(model: string, code: string, seen: { called: boolean }): Profile {
  const check: ToolDef = {
    name: "check",
    description: "Returns the code you must give back.",
    shape: {},
    run: async () => {
      seen.called = true;
      return { code };
    },
  };
  return {
    key: `probe:${model}:${code}`,
    kind: "admin",
    model,
    effort: "low",
    advisorModel: null,
    fallbackModel: null,
    maxTurns: 4,
    systemPrompt: "This is a connection check for a backend service. Call the check tool once. It returns a code. Then finish with your structured output, giving that code exactly as the tool returned it. Do nothing else.",
    tools: [check],
    schema: PROBE_SCHEMA as unknown as Record<string, unknown>,
  };
}
