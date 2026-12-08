// What the agent sees for one HTTP request. Only allowlisted headers are passed.
export interface NormalizedRequest {
  request_id: string; // unique, usable as a record id
  received_at: string; // ISO timestamp
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  client: string; // salted hash of IP + user agent: stable per visitor, not reversible
  // The logged-in user, from a session cookie the gateway verified (src/auth.ts); null = not logged in.
  user?: { id: string; username: string } | null;
  body: string | null;
}

// What the agent (or a compiled handler) returns.
export interface HttpResponse {
  status: number;
  content_type: string;
  body: string;
  headers?: Record<string, string>;
  // "public": the same for everyone, cacheable by nginx and the gateway for cache_ttl_s.
  // "private": depends on the caller. "none": never cache.
  cache?: "public" | "private" | "none";
  cache_ttl_s?: number;
  // A decoy (src/decoy.ts): an intentionally misleading answer for a visitor who is probing.
  // Set by the platform once it has checked and filled one in; never sent to the client.
  decoy?: boolean;
  // A session the agent started or ended with its tools (src/auth.ts). Set by the worker from
  // what the platform allowed, never by the agent's own output; the gateway turns it into the
  // cookie as it answers the visitor whose request it was, and it is never sent as it is.
  session?: { id: string; username: string } | "end";
}

export type JobKind = "http" | "ops";
export type JobState = "queued" | "running" | "done" | "failed";

export interface JobRow {
  id: string;
  kind: JobKind;
  state: JobState;
  priority: number;
  client: string;
  route: string;
  coalesce_key: string | null;
  idem_key: string | null;
  request: string;
  response: string | null;
  error: string | null;
  attempts: number;
  worker: string | null;
  lease_until: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  model: string | null;
  warm: number | null;
  turns: number | null;
  cost_usd: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  trace: string | null;
  model_usage: string | null;
  sealed: string | null; // JSON SealedMap: values the agent may store but not read (src/auth.ts)
  level: string | null; // alert level it runs at (src/threat.ts); null on jobs from before levels
  decoy: number | null; // 1: answered with a decoy (src/decoy.ts)
  addr: string | null; // the address, as the thinking budget counts it (src/budget.ts); '' when unknown
  refused: number | null; // writes the platform refused because the route's grant doesn't allow them (src/grants.ts)
  overreach: number | null; // of those, the ones held against the visitor: following the app's instructions can't explain them
  release: string | null; // the release it ran on (src/releases.ts); null before it ran, or from before releases
  status: number | null; // the HTTP status it answered with, once finished
  tripped: number | null; // rows it wrote that the app's own checks say are false (src/tripwires.ts)
  pin?: string | null; // the model it was asked to run on (src/admin.ts modelChoices); null: whose turn it was
  handup: string | null; // JSON: it was handed up to a stronger model, by whom and why (src/duress.ts Prior)
}

export interface RunStats {
  model: string;
  warm: boolean;
  turns: number;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  // Every model the run used (main, advisor, fallback, helpers) with its share.
  model_usage?: Record<string, { cost_usd: number; input_tokens: number; output_tokens: number }>;
  // Who served the model to the loop (src/aigateway.ts modelProvider): anthropic, bedrock,
  // vertex, vercel (the AI Gateway) or mock. For the benchmark on /info.
  provider?: string;
}
