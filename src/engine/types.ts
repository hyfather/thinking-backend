import type { ToolContext, ToolDef } from "../tools.ts";
import type { RunStats } from "../types.ts";

// A Profile is everything that is the same for every job of one kind/route:
// model, effort, tools, system prompt. Warm processes are keyed by profile,
// because Claude Code fixes these at process start.
export interface Profile {
  key: string;
  kind: "http" | "ops" | "admin"; // admin: the owner's model picks (src/admin.ts), and a model's trial run
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  advisorModel: string | null; // Claude Code's server-side advisor tool (null = off)
  fallbackModel: string | null; // used when the main model is overloaded or unavailable
  maxTurns: number;
  systemPrompt: string;
  tools: ToolDef[];
  schema: Record<string, unknown>;
}

export interface RunLimits {
  maxTurns?: number; // stop the run after this many model turns (<= profile.maxTurns)
}

export interface EngineResult {
  output: unknown; // matches profile.schema
  stats: RunStats;
}

// The core loop is engine-agnostic: Claude Code is the default, and the same
// contract fits any agent runtime that can call tools and return JSON.
export interface Engine {
  readonly name: string;
  run(profile: Profile, userMessage: string, ctx: ToolContext, signal: AbortSignal, limits?: RunLimits): Promise<EngineResult>;
  // Keep this many pre-started processes ready for a profile (0 = none).
  setSpares(profile: Profile, n: number): void;
  close(): Promise<void>;
}
