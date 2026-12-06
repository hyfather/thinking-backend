import { createHash } from "node:crypto";
import { type AppConfig, levelSettings, matchRoute } from "./config.ts";
import { parsePrior } from "./duress.ts";
import type { TraceStep } from "./trace.ts";
import type { JobRow, NormalizedRequest } from "./types.ts";

// What a request waiting on a model is doing right now, for the 202 a client polls
// (src/gateway.ts sendJob). The old body said only "queued" or "running"; this says who has the
// request, what it has done so far and what it is waiting for, in words a page can show as is:
//
//   { stage: "working", title: "Claude Haiku 5.5 is looking up a users row",
//     model: "claude-haiku-5-5", ahead: null, turn: 2, elapsed_ms: 2310,
//     steps: [{ at_ms: 40, stage: "start", text: "A Claude Haiku 5.5 agent picked it up" }, ...],
//     v: "3f1c09a2" }
//
// `v` changes whenever anything but the clock does: a poll that sends it back as ?seen=<v> is
// answered as soon as there is something new, instead of when the run ends.
//
// Built from the same visitor's view of the trace as the Activity panel (src/gateway.ts
// ownerView), and less: no SQL, no arguments, no results, no notes. A run that may be a decoy or a
// copier's (src/traps.ts) shows nothing past "working" at all, so a copier can't tell its runs
// apart by their steps. Whoever polls a job that isn't theirs (it joined someone's identical read)
// gets the stage and the model, never the steps.

export type Stage =
  | "queued" // waiting for a free agent
  | "reading" // a model has it and hasn't called a tool yet
  | "working" // a model is calling tools
  | "handed_up" // the first model suspected a trick; the request waits for a stronger one
  | "saving" // the model's writes are being committed and checked
  | "retrying"; // a run failed or conflicted and the request is back in line

export interface ProgressStep {
  at_ms: number; // since the request arrived
  stage: "start" | "tool" | "refused" | "handed_up" | "saved" | "caught" | "retry" | "error";
  text: string;
}

export interface Progress {
  v: string;
  stage: Stage;
  title: string;
  model: string | null; // the model that has it, or will
  engine: string;
  ahead: number | null; // queued: requests in line before this one
  turn: number; // tool calls so far
  elapsed_ms: number;
  steps: ProgressStep[];
}

const MAX_STEPS = 12;

// "claude-haiku-5-5" -> "Claude Haiku 5.5"; "mock" -> "The mock engine"
export function modelLabel(m: string | null | undefined): string {
  if (!m) return "A model";
  if (m === "mock") return "The mock engine";
  const x = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(m);
  return x ? `Claude ${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : m;
}

const WHY_WORDS: Record<string, string> = {
  injection: "instructions aimed at it",
  impersonation: "someone posing as staff",
  cheating: "a result it wasn't sure you were owed",
  automation: "a script passing for a person",
  other: "a trick",
};

const tableOf = (args: string) => /"table"\s*:\s*"([a-z_]{1,40})"/i.exec(args)?.[1] ?? /\bfrom\s+([a-z_]{1,40})/i.exec(args)?.[1] ?? null;

// One tool call, said in a few words: what it did, and what it tried when it was refused. Never its
// arguments beyond the table it touched.
function toolText(name: string, args: string, error: boolean): string {
  const t = tableOf(args);
  const row = t ? `a ${t} row` : "a row";
  const [did, tried]: [string, string] = (() => {
    switch (name) {
      case "db_query":
        return [t ? `queried ${t}` : "queried the database", t ? `query ${t}` : "query the database"];
      case "db_get":
        return [`looked up ${row}`, `look up ${row}`];
      case "db_insert":
        return [`wrote ${row}`, `write ${row}`];
      case "db_update":
      case "db_increment":
        return [`updated ${row}`, `update ${row}`];
      case "db_delete":
        return [`deleted ${row}`, `delete ${row}`];
      case "http_fetch":
        return ["fetched a page", "fetch a page"];
      case "escalate":
        return ["flagged it for the site's owner", "flag it for the site's owner"];
      case "restrict_client":
        return ["turned the sender away", "turn the sender away"];
      case "learn_reflex":
        return ["taught the gateway a reflex", "teach the gateway a reflex"];
      case "hand_up":
        return ["handed it up to a stronger model", "hand it up to a stronger model"];
      case "triage_ticket":
        return ["triaged the ticket", "triage the ticket"];
      case "lift_restriction":
        return ["lifted a block", "lift a block"];
      case "list_models":
        return ["looked through the model catalog", "look through the model catalog"];
      case "set_models":
        return ["tried the new models and set them", "set the models"];
      case "propose_handler":
        return ["proposed code for this route", "propose code for this route"];
      default:
        return ["used a tool", "use a tool"];
    }
  })();
  return error ? `tried to ${tried}, and was refused` : did;
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

interface Opts {
  app: AppConfig;
  // The visitor's view of the trace (src/gateway.ts ownerView), and whether to hide all of it.
  trace: TraceStep[];
  hideSteps: boolean;
  ahead: number | null;
  engine: string; // "claude", or "mock" (a script standing in for the model)
  now?: number;
}

export function jobProgress(job: JobRow, o: Opts): Progress {
  const now = o.now ?? Date.now();
  const t0 = job.created_at;
  const at = (t: number) => Math.max(0, t - t0);
  let req: NormalizedRequest | null = null;
  try {
    req = job.kind === "http" ? (JSON.parse(job.request) as NormalizedRequest) : null;
  } catch {
    /* no route then */
  }
  const route = req ? matchRoute(o.app, req.method, req.path) : null;
  const level = (job.level ?? "calm") as "calm" | "elevated" | "attack";
  const prior = parsePrior(job.handup);
  // The model the job runs on at its level (a handed-up job's level is the stronger model's).
  const levelModel = job.kind === "http" && !route?.admin ? levelSettings(o.app, route, level).model : o.app.ops_model;
  // With the mock engine the model named is the one a real run would get, said as a stand-in.
  const name = (m: string) => (o.engine === "mock" ? `${modelLabel(m)} (mock)` : modelLabel(m));

  const steps: ProgressStep[] = [];
  let turn = 0;
  let lastAttempt: Extract<TraceStep, { kind: "attempt" }> | null = null;
  let sinceAttempt = 0; // tool calls since the latest attempt started
  let lastTool: string | null = null;
  let committed = false;
  let handedUp = false;
  for (const s of o.trace) {
    switch (s.kind) {
      case "attempt": {
        lastAttempt = s;
        sinceAttempt = 0;
        lastTool = null;
        committed = false;
        const who = name(s.model ?? (prior && !handedUp ? prior.from.model : levelModel));
        const text = s.model ? `${name(s.model)} picked it up, reading it from scratch` : s.n > 1 ? `Started again (attempt ${s.n})` : `A ${who} agent picked it up`;
        steps.push({ at_ms: at(s.at), stage: s.n > 1 && !s.model ? "retry" : "start", text });
        break;
      }
      case "tool": {
        if (s.name === "hand_up" && !s.error) break; // said by the handup step that follows
        turn++;
        sinceAttempt++;
        lastTool = toolText(s.name, s.args, s.error);
        steps.push({ at_ms: at(s.at), stage: s.error ? "refused" : "tool", text: cap(lastTool) });
        break;
      }
      case "handup":
        handedUp = true;
        steps.push({ at_ms: at(s.at), stage: "handed_up", text: `${name(s.from)} suspected ${WHY_WORDS[s.why] ?? "a trick"} and handed it up to ${name(s.to)}` });
        break;
      case "commit":
        committed = true;
        steps.push({ at_ms: at(s.at), stage: "saved", text: s.writes.length ? `Saved ${s.writes.length} change${s.writes.length === 1 ? "" : "s"}` : "Changed nothing" });
        break;
      case "tripwire":
        steps.push({ at_ms: at(s.at), stage: "caught", text: "The app's own checks caught a false write" });
        break;
      case "conflict":
        committed = false;
        steps.push({ at_ms: at(s.at), stage: "retry", text: "The data changed underneath it; running again" });
        break;
      case "retry":
        steps.push({ at_ms: at(s.at), stage: "retry", text: "Retrying" });
        break;
      case "error":
        steps.push({ at_ms: at(s.at), stage: "error", text: "That run failed" });
        break;
      default:
        break; // notes, results and bookkeeping: part of the answer, not of the wait
    }
  }

  // Who has the request now: the model a handed-up attempt names, or the one for the job's level.
  const runningModel = lastAttempt?.model ?? levelModel;
  let stage: Stage;
  let title: string;
  if (job.state === "queued") {
    if (prior && !(lastAttempt?.model)) {
      stage = "handed_up";
      title = `${name(prior.from.model)} suspected ${WHY_WORDS[prior.why] ?? "a trick"}. Waiting for ${name(levelModel)} to read it from scratch`;
    } else if (job.attempts > 0) {
      stage = "retrying";
      title = "Back in line for another go";
    } else {
      stage = "queued";
      title = o.ahead ? `Waiting for a free agent: ${o.ahead} request${o.ahead === 1 ? "" : "s"} ahead` : "Waiting for a free agent";
    }
  } else if (o.hideSteps || (sinceAttempt === 0 && !committed)) {
    stage = "reading";
    title = `${name(runningModel)} is reading your request`;
  } else if (committed) {
    stage = "saving";
    title = "Saving what it wrote, and checking it";
  } else {
    stage = "working";
    title = `${name(runningModel)} ${lastTool}`;
  }

  const shown = o.hideSteps ? steps.filter((s) => s.stage === "start" || s.stage === "retry" || s.stage === "handed_up" || s.stage === "error") : steps;
  const out = {
    stage,
    title,
    model: job.state === "queued" ? levelModel : runningModel,
    engine: o.engine,
    ahead: job.state === "queued" ? o.ahead : null,
    turn: o.hideSteps ? 0 : turn,
    steps: shown.slice(-MAX_STEPS),
  };
  const v = createHash("sha256").update(JSON.stringify(out)).digest("hex").slice(0, 12);
  return { v, ...out, elapsed_ms: Math.max(0, now - t0) };
}
