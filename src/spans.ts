import type { TraceStep } from "./trace.ts";

// Where a run's time went, from its trace: shared by /info's run list (src/gateway.ts), the
// Activity panel and the live status under each answer (src/progress.ts).

// Tool calls reduced to what is safe to show anyone: the tool and the data
// namespace it touched. No keys, values, notes, reasons or request content.
export function publicSteps(trace: TraceStep[]) {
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
export type Span =
  | { k: "queue" | "model"; at: number; ms: number; n?: number; open?: boolean }
  | { k: "calls"; at: number; ms: number; exec: number; calls: { name: string; ns: string; ms: number; at: number; err: boolean }[] }
  | { k: "mark"; at: number; ms: 0; what: string };
export function runSpans(j: { created_at: number; started_at: number | null; finished_at: number | null }, trace: TraceStep[], now: number): Span[] {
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
