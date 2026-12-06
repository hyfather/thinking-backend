import type { DB } from "./db.ts";

// A step-by-step record of how one job was handled: every tool call the agent
// made (with short previews of arguments and results), its interim notes, the
// state commit, conflicts and retries. Stored on the job row and flushed after
// every step, so the frontend can show a run while it is still in progress.
//
// Previews are truncated and only ever shown to the session that made the
// request (see /_ia/activity in the gateway).

export type TraceStep =
  // `model`: on a request handed up to a stronger model (src/duress.ts), the one this attempt runs on.
  | { kind: "attempt"; at: number; n: number; queued_ms: number; model?: string }
  | { kind: "tool"; at: number; turn: number; name: string; args: string; result: string; error: boolean; ms: number }
  | { kind: "note"; at: number; turn: number; text: string }
  | { kind: "commit"; at: number; writes: string[] }
  | { kind: "conflict"; at: number; key: string }
  | { kind: "retry"; at: number; reason: string }
  | { kind: "error"; at: number; message: string }
  // The run answered with a decoy (src/decoy.ts): served with these canaries, or replaced by a
  // plain 404. Its writes, if any, were thrown away. Shown to the site's owner only.
  | { kind: "decoy"; at: number; served: boolean; canaries: string[]; discarded: number; why?: string }
  // A support desk ticket was recorded (src/support.ts): its category, what came of it, why a
  // lift the agent asked for was refused, and how many database writes were thrown away.
  | { kind: "desk"; at: number; category: string; outcome: string; lifted: boolean; why_not?: string; discarded?: number }
  // The agent asked for a reflex (src/reflex.ts): learned (or an identical live one extended), or
  // why not. Which part of the request and how, never the value.
  | { kind: "reflex"; at: number; learned: boolean; where: string; op: string; minutes: number; id?: number; extended?: boolean; why_not?: string }
  // The app's own checks found rows this run committed false (src/tripwires.ts): which checks.
  // The write stands; the visitor sees this step on their own run, like everyone's on /challenge.
  | { kind: "tripwire"; at: number; tripped: { id: string; title: string }[] }
  // The model reading the request suspected a trick and handed it up to a stronger one (src/duress.ts):
  // what it suspected; its writes, if any, were thrown away. The visitor sees this on their own run.
  | { kind: "handup"; at: number; from: string; to: string; why: string; discarded?: number; turns?: number; cost_usd?: number }
  // What the model it was handed up to made of it: a trick, ordinary (a false alarm), undecided (it
  // didn't say), or failed (it never answered).
  | { kind: "verdict"; at: number; verdict: "trick" | "ordinary" | "undecided" | "failed"; by: string; from: string }
  // A run on a route with trap streets (src/traps.ts) for a visitor judged to be copying, or one
  // that judged them so: whether the platform picked this item, whether the run marked them, how
  // many made-up passages were kept as fingerprints, or why a made-up answer was refused. Shown to
  // the site's owner only, and it hides the rest of the run from everyone else: a copier comparing
  // their runs must not be able to tell which answers to doubt.
  | { kind: "trap"; at: number; copier: boolean; trap_street: boolean; marked: boolean; planted: number; unmatched?: number; refused?: string; discarded?: number }
  // The owner changed which models run the loop (src/admin.ts): what each slot runs now, and the
  // trial run each new model passed first.
  | { kind: "models"; at: number; picks: Record<string, string>; trials: { model: string; ok: boolean; ms: number }[] }
  | { kind: "result"; at: number; status: number; turns: number; cost_usd: number; warm: boolean; model: string };

// Without `at` (filled in by add); a plain Omit would collapse the union.
type StepInput = TraceStep extends infer S ? (S extends TraceStep ? Omit<S, "at"> : never) : never;

const MAX_STEPS = 120;
// Past the cap only what says how a run ended is kept, and the steps that decide what anyone but
// the owner may see of it (src/gateway.ts ownerView): a decoy, a copier's run, a reflex. A few per
// run at most, so the cap still holds.
const KEEP = new Set<TraceStep["kind"]>(["result", "commit", "error", "decoy", "trap", "desk", "reflex", "tripwire", "models"]);
const PREVIEW = 400;

export const preview = (v: unknown, n = PREVIEW): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? "";
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

export class Trace {
  private db: DB | null;
  private jobId: string;
  readonly steps: TraceStep[];
  turn = 0; // the engine updates this as model turns arrive

  constructor(db: DB | null, jobId: string, existing: string | null = null) {
    this.db = db;
    this.jobId = jobId;
    let prev: TraceStep[] = [];
    try {
      const v = existing ? JSON.parse(existing) : [];
      if (Array.isArray(v)) prev = v;
    } catch {
      /* corrupt trace: start over */
    }
    this.steps = prev;
  }

  add(step: StepInput): void {
    if (this.steps.length >= MAX_STEPS) {
      if (this.steps.length === MAX_STEPS) this.steps.push({ kind: "note", at: Date.now(), turn: this.turn, text: "(trace truncated)" });
      if (!KEEP.has(step.kind)) return;
    }
    this.steps.push({ ...step, at: Date.now() } as TraceStep);
    this.flush();
  }

  tool(name: string, args: unknown, resultText: string, error: boolean, ms: number): void {
    this.add({ kind: "tool", turn: this.turn, name, args: preview(args), result: preview(resultText), error, ms });
  }

  note(text: string): void {
    const t = text.trim();
    if (t) this.add({ kind: "note", turn: this.turn, text: preview(t, 1000) });
  }

  private flush(): void {
    if (!this.db) return;
    try {
      this.db.prepare("UPDATE jobs SET trace = ? WHERE id = ?").run(JSON.stringify(this.steps), this.jobId);
    } catch {
      // a trace is diagnostics; never fail a job over it
    }
  }
}
