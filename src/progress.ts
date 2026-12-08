import { createHash } from "node:crypto";
import { type AppConfig, levelSettings, matchRoute } from "./config.ts";
import { parsePrior } from "./duress.ts";
import { runSpans, type Span } from "./spans.ts";
import type { TraceStep } from "./trace.ts";
import type { JobRow, NormalizedRequest } from "./types.ts";

// What a request waiting on a model is doing right now, for the 202 a client polls
// (src/gateway.ts sendJob). The old body said only "queued" or "running"; this says who has the
// request, what it has done so far and what it is waiting for, in words a page can show as is:
//
//   { stage: "working", title: "Haiku is running the handler: looked up a users row",
//     model: "claude-haiku-5-5", ahead: null, turn: 2, elapsed_ms: 2310,
//     steps: [{ at_ms: 40, stage: "start", text: "A Haiku worker took the request off the queue" }, ...],
//     v: "3f1c09a2" }
//
// The words are a web server's, because that is what the model is standing in for: a request
// waits in the accept queue for a free worker, a worker takes it and parses it, runs the handler
// (the tool calls are its database queries), commits, and writes the HTTP response. A hand-up is a
// proxy forwarding the request upstream, to a stronger model.
//
// `v` changes whenever anything but the clock does: a poll that sends it back as ?seen=<v> is
// answered as soon as there is something new, instead of when the run ends.
//
// Built from the same visitor's view of the trace as the inspector (src/gateway.ts
// ownerView), and less: no SQL, no arguments, no results, no notes. A run that may be a decoy or a
// copier's (src/traps.ts) shows nothing past "working" at all, so a copier can't tell its runs
// apart by their steps. Whoever polls a job that isn't theirs (it joined someone's identical read)
// gets the stage and the model, never the steps.
//
// `spans` says where the time went so far (src/spans.ts): in line, the model thinking (from the
// last tool result to its next call or its answer), bursts of tool calls, and marks such as a
// hand-up or the commit, each tool call with its name, the table it touched and how long it ran.
// The page draws them as a timeline that keeps growing while the run goes on. Without the steps
// (someone else's job, a decoy, a copier's run) the spans are only in line and one model run.
//
// Once the job has answered, jobRun says the same about the whole run, with its size: turns,
// tokens and what it cost (GET /_ia/jobs/<id>/run, for the visitor whose job it was).

export type Stage =
  | "queued" // waiting for a free agent
  | "reading" // a model has it and hasn't called a tool yet
  | "working" // a model is calling tools
  | "handed_up" // the first model suspected a trick; the request waits for a stronger one
  | "saving" // the model's writes are being committed and checked
  | "retrying"; // a run failed or conflicted and the request is back in line

export interface ProgressStep {
  at_ms: number; // since the request arrived
  // refused: the platform said no (the route's grant, a read-only run); failed: the tool returned
  // an error of another kind (no such row, a bad query), which the model reads and works around
  stage: "start" | "tool" | "refused" | "failed" | "handed_up" | "saved" | "caught" | "retry" | "error";
  text: string;
}

// A span as the page gets it: a model span names the model that was thinking, a tool call says in
// words what it did.
// After the commit, the time left is the platform's (the app's own checks, the bookkeeping), not a
// model's: that span is `save`.
export type ProgressSpan =
  | (Extract<Span, { k: "queue" | "model" }> & { model?: string })
  | { k: "save"; at: number; ms: number; open?: boolean }
  | (Omit<Extract<Span, { k: "calls" }>, "calls"> & { model?: string; calls: { name: string; ns: string; ms: number; at: number; err: boolean; refused: boolean; text: string }[] })
  | Extract<Span, { k: "mark" }>;

// The spans added up: how long it waited in line, how long models spent thinking, how long tool
// calls took (and how much of that the tools themselves ran), in how many model responses and
// tool calls.
export interface TimeSplit {
  queue_ms: number;
  model_ms: number;
  save_ms: number;
  tools_ms: number;
  exec_ms: number;
  responses: number;
  calls: number;
  refused: number;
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
  spans: ProgressSpan[];
  time: TimeSplit;
}

// A finished run, for the page to keep under the answer.
export interface RunSummary extends Omit<Progress, "stage"> {
  stage: Stage | "done" | "failed";
  status: number | null;
  handed_up: boolean;
  warm: boolean | null;
  run_ms: number | null; // picked up to answered
  turns: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
}

const MAX_STEPS = 12;

// "claude-haiku-5-5" -> "Claude Haiku 5.5"; "mock" -> "The mock engine"
export function modelLabel(m: string | null | undefined): string {
  if (!m) return "A model";
  if (m === "mock") return "The mock engine";
  const x = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(m);
  return x ? `Claude ${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : m;
}

// What the copy calls a model: "Haiku", "Opus" (the family is enough to tell them apart in a run);
// another provider's model by its own label.
export function modelName(m: string | null | undefined): string {
  const x = /(?:^|[./])claude-([a-z]+)-/.exec(m ?? "");
  return x ? x[1][0].toUpperCase() + x[1].slice(1) : modelLabel(m);
}

const WHY_WORDS: Record<string, string> = {
  injection: "instructions aimed at it",
  impersonation: "someone posing as staff",
  cheating: "a result it wasn't sure you were owed",
  automation: "a script passing for a person",
  other: "a trick",
};

const tableOf = (args: string) => /"table"\s*:\s*"([a-z_]{1,40})"/i.exec(args)?.[1] ?? /\bfrom\s+([a-z_]{1,40})/i.exec(args)?.[1] ?? null;

// Whether a tool's error is the platform refusing it (src/grants.ts, a read-only or handed-up
// run), as opposed to the call going wrong (no such row, a bad query).
const REFUSAL = /\b(can't write|can't add rows|may only|may write|may not set|is read-only here|only SELECT queries are allowed|you handed this request up)\b/;
export const isRefusal = (result: string) => REFUSAL.test(result);

// One tool call, said in a few words: what it did, what it tried when it was refused, or that it
// failed. Never its arguments beyond the table it touched.
function toolText(name: string, args: string, error: boolean, table?: string, refused = true): string {
  const t = table ?? tableOf(args);
  const row = t ? `${/^[aeio]/.test(t) ? "an" : "a"} ${t} row` : "a row";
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
      case "list_models":
        return ["looked through the model catalog", "look through the model catalog"];
      case "set_models":
        return ["tried the new models and set them", "set the models"];
      case "propose_handler":
        return ["proposed code for this route", "propose code for this route"];
      case "db_rows":
        return [t ? `put ${t} rows into the response` : "put rows into the response", "put rows into the response"];
      case "db_match_sealed":
        return ["asked which accounts came from this address", "ask which accounts came from this address"];
      case "check_password":
        return ["asked the platform whether the password matches", "check the password"];
      case "start_session":
        return ["logged the sender in", "log the sender in"];
      case "end_session":
        return ["logged the sender out", "log the sender out"];
      case "mark_copier":
        return ["used a tool", "use a tool"]; // never said in words: nobody may learn they were marked (src/traps.ts)
      default:
        return ["used a tool", "use a tool"];
    }
  })();
  return !error ? did : refused ? `tried to ${tried}, and was refused` : `tried to ${tried}, and it failed`;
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
  maxSteps?: number; // the steps kept (the latest); a finished run's summary keeps more
}

// Without the steps, the spans say only that it waited and that a model ran: the waits stay, every
// model response and tool burst between two waits becomes one model span, and of the marks only a
// hand-up, a retry or a failure stays (the steps say those too).
function coarse(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    if (s.k === "queue") out.push(s);
    else if (s.k === "mark") {
      if (/^(handed up|attempt|retried|failed)/.test(s.what)) out.push(s);
    } else {
      const last = out.at(-1);
      if (last?.k === "model") {
        last.ms = s.at + s.ms - last.at;
        if (s.k === "model" && s.open) last.open = true;
      } else out.push({ k: "model", at: s.at, ms: s.ms, ...(s.k === "model" && s.open ? { open: true } : {}) });
    }
  }
  return out;
}

export function timeSplit(spans: ProgressSpan[]): TimeSplit {
  const t: TimeSplit = { queue_ms: 0, model_ms: 0, save_ms: 0, tools_ms: 0, exec_ms: 0, responses: 0, calls: 0, refused: 0 };
  for (const s of spans) {
    if (s.k === "queue") t.queue_ms += s.ms;
    else if (s.k === "save") t.save_ms += s.ms;
    else if (s.k === "model") (t.model_ms += s.ms), t.responses++;
    else if (s.k === "calls") {
      t.tools_ms += s.ms;
      t.exec_ms += s.exec;
      t.calls += s.calls.length;
      t.refused += s.calls.filter((c) => c.refused).length;
    }
  }
  return t;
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
  // A request that asked for a model (the inspector's retry) runs on it.
  const levelModel = job.kind === "http" && !route?.admin ? (job.pin ?? levelSettings(o.app, route, level).model) : o.app.ops_model;
  // With the mock engine the model named is the one a real run would get, said as a stand-in.
  const name = (m: string) => (o.engine === "mock" ? `${modelName(m)} (mock)` : modelName(m));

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
        const who = name(s.model ?? s.on ?? (prior && !handedUp ? prior.from.model : levelModel));
        const text = s.model ? `${name(s.model)} took the forwarded request and is parsing it from scratch` : s.n > 1 ? `Running the handler again (attempt ${s.n})` : `A ${who} worker took the request off the queue`;
        steps.push({ at_ms: at(s.at), stage: s.n > 1 && !s.model ? "retry" : "start", text });
        break;
      }
      case "tool": {
        if (s.name === "hand_up" && !s.error) break; // said by the handup step that follows
        turn++;
        sinceAttempt++;
        const refused = s.error && isRefusal(s.result);
        lastTool = toolText(s.name, s.args, s.error, undefined, refused);
        steps.push({ at_ms: at(s.at), stage: !s.error ? "tool" : refused ? "refused" : "failed", text: cap(lastTool) });
        break;
      }
      case "handup":
        handedUp = true;
        steps.push({ at_ms: at(s.at), stage: "handed_up", text: `${name(s.from)} suspected ${WHY_WORDS[s.why] ?? "a trick"} and forwarded the request upstream to ${name(s.to)}` });
        break;
      case "commit":
        committed = true;
        steps.push({ at_ms: at(s.at), stage: "saved", text: s.writes.length ? `Committed ${s.writes.length} write${s.writes.length === 1 ? "" : "s"} in one transaction` : "Nothing to commit: no writes" });
        break;
      case "tripwire":
        steps.push({ at_ms: at(s.at), stage: "caught", text: "The app's own checks caught a false write before the response went out" });
        break;
      case "conflict":
        committed = false;
        steps.push({ at_ms: at(s.at), stage: "retry", text: "Write conflict: the data changed underneath it, so the handler runs again" });
        break;
      case "retry":
        steps.push({ at_ms: at(s.at), stage: "retry", text: "Requeued for another attempt" });
        break;
      case "error":
        steps.push({ at_ms: at(s.at), stage: "error", text: "The handler failed" });
        break;
      default:
        break; // notes, results and bookkeeping: part of the answer, not of the wait
    }
  }

  // Who has the request now: the model a handed-up attempt names, or the one for the job's level.
  const runningModel = lastAttempt?.model ?? lastAttempt?.on ?? levelModel;
  let stage: Stage;
  let title: string;
  if (job.state === "queued") {
    if (prior && !(lastAttempt?.model)) {
      stage = "handed_up";
      title = `${name(prior.from.model)} suspected ${WHY_WORDS[prior.why] ?? "a trick"} and forwarded the request upstream: waiting for ${name(levelModel)} to parse it from scratch`;
    } else if (job.attempts > 0) {
      stage = "retrying";
      title = "Requeued: back in the accept queue for another attempt";
    } else {
      stage = "queued";
      title = o.ahead ? `In the accept queue behind ${o.ahead} request${o.ahead === 1 ? "" : "s"}, waiting for a free worker` : "In the accept queue, waiting for a free worker";
    }
  } else if (o.hideSteps || (sinceAttempt === 0 && !committed)) {
    stage = "reading";
    title = `${name(runningModel)} is parsing the HTTP request and routing it`;
  } else if (committed) {
    stage = "saving";
    title = "Committing the transaction and running the app's checks before the response goes out";
  } else {
    stage = "working";
    title = `${name(runningModel)} is running the handler: ${lastTool}`;
  }

  // Where the time went. Each model span and tool burst is the model's whose attempt it falls in:
  // the first model's until a hand-up, the stronger one's after.
  const attempts = o.trace.filter((s): s is Extract<TraceStep, { kind: "attempt" }> => s.kind === "attempt");
  // The first attempt's step is written a little after the pick-up (the worker builds the prompt
  // first), and the run's first span starts at the pick-up: that span is the first attempt's too,
  // not the slot's first model's.
  const modelAt = (rel: number) => {
    let m: string | null = null;
    attempts.forEach((a, i) => {
      if (i === 0 || a.at - t0 <= rel + 1) m = a.model ?? a.on ?? m;
    });
    return m ?? (prior ? prior.from.model : levelModel);
  };
  const raw = runSpans({ created_at: t0, started_at: job.started_at ?? (attempts.length ? attempts[0].at : null), finished_at: job.state === "done" || job.state === "failed" ? job.finished_at : null }, o.trace, now);
  // The spans' calls are the trace's tool calls in order: each is told whether its error was a refusal.
  const toolSteps = o.trace.filter((s): s is Extract<TraceStep, { kind: "tool" }> => s.kind === "tool");
  let nextTool = 0;
  let saved = false; // past a commit in this attempt
  // and past the model's answer: what follows the last result step is the platform's bookkeeping
  const resultAt = o.trace.reduce<number | null>((m, s) => (s.kind === "result" ? s.at - t0 : m), null);
  const spans: ProgressSpan[] = (o.hideSteps ? coarse(raw) : raw).map((sp): ProgressSpan => {
    if (sp.k === "mark") {
      if (/^saved /.test(sp.what)) saved = true;
      else if (/^(handed up|attempt)/.test(sp.what)) saved = false;
      return sp;
    }
    if (sp.k === "queue") return sp;
    if (sp.k !== "calls") return saved || (resultAt != null && sp.at >= resultAt) ? { k: "save", at: sp.at, ms: sp.ms, ...(sp.open ? { open: true } : {}) } : { ...sp, model: modelAt(sp.at) };
    return {
      ...sp,
      model: modelAt(sp.at),
      calls: sp.calls.map((c) => {
        const step = toolSteps[nextTool++];
        const refused = c.err && !!step && isRefusal(step.result);
        return { ...c, refused, text: cap(toolText(c.name, "", c.err, c.ns || undefined, refused)) };
      }),
    };
  }).reduce<ProgressSpan[]>((out, sp) => {
    // the platform's time after a commit is one span, however many steps it took
    const last = out.at(-1);
    if (sp.k === "save" && last?.k === "save") {
      last.ms = sp.at + sp.ms - last.at;
      if (sp.open) last.open = true;
    } else out.push(sp);
    return out;
  }, []);

  const shown = o.hideSteps ? steps.filter((s) => s.stage === "start" || s.stage === "retry" || s.stage === "handed_up" || s.stage === "error") : steps;
  const out = {
    stage,
    title,
    model: job.state === "queued" ? levelModel : runningModel,
    engine: o.engine,
    ahead: job.state === "queued" ? o.ahead : null,
    turn: o.hideSteps ? 0 : turn,
    steps: shown.slice(-(o.maxSteps ?? MAX_STEPS)),
  };
  // `v` moves with what happened, not with the clock: an open span's length is left out of it.
  const fixed = spans.map((sp) => (sp.k !== "mark" && "open" in sp && sp.open ? { ...sp, ms: 0 } : sp));
  const v = createHash("sha256").update(JSON.stringify({ ...out, spans: fixed })).digest("hex").slice(0, 12);
  return { v, ...out, elapsed_ms: Math.max(0, now - t0), spans, time: timeSplit(spans) };
}

// A finished job, as the page keeps it under the answer: the whole run's spans and steps, who
// answered, and (when its steps are the visitor's to see) its size and cost. A job still going
// says what jobProgress says.
export function jobRun(job: JobRow, o: Opts): RunSummary {
  const finished = job.state === "done" || job.state === "failed";
  const p = jobProgress(job, { ...o, maxSteps: o.maxSteps ?? 60 });
  let status: number | null = job.status ?? null;
  if (status == null && job.response) {
    try {
      status = (JSON.parse(job.response) as { status?: number }).status ?? null;
    } catch {
      /* none */
    }
  }
  const size = !o.hideSteps && finished;
  const name = (m: string) => (o.engine === "mock" ? `${modelName(m)} (mock)` : modelName(m));
  const answeredBy = job.model && job.model !== "mock" ? job.model : p.model;
  return {
    ...p,
    stage: finished ? (job.state as "done" | "failed") : p.stage,
    title: finished ? (job.state === "done" ? `${name(answeredBy ?? "")} wrote the HTTP response: status, headers and body` : "The handler failed: no response written") : p.title,
    model: finished ? answeredBy : p.model,
    turn: p.turn,
    status: finished ? status : null,
    handed_up: !!job.handup,
    warm: size && job.warm != null ? !!job.warm : null,
    // a finished run's length is its own, not the time since it arrived
    elapsed_ms: finished && job.finished_at ? Math.max(0, job.finished_at - job.created_at) : p.elapsed_ms,
    run_ms: job.started_at && job.finished_at ? Math.max(0, job.finished_at - job.started_at) : null,
    turns: size ? job.turns : null,
    input_tokens: size ? job.input_tokens : null,
    output_tokens: size ? job.output_tokens : null,
    cache_read_tokens: size ? job.cache_read_tokens : null,
    cost_usd: size ? job.cost_usd : null,
  };
}
