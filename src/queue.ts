import { randomBytes } from "node:crypto";
import { pruneArena } from "./arena.ts";
import { type DB, tx } from "./db.ts";
import { pruneTraps } from "./traps.ts";
import type { HttpResponse, JobKind, JobRow, RunStats } from "./types.ts";

// A durable priority queue in SQLite. Job ids are 128-bit random, so knowing an
// id is the capability to read its result (that is how 202 + polling works).

export const newId = () => randomBytes(16).toString("hex");

export interface EnqueueInput {
  kind: JobKind;
  priority: number;
  client: string;
  route: string;
  request: unknown;
  coalesceKey?: string | null; // identical in-flight work shares one job
  idemKey?: string | null; // Idempotency-Key: a retried POST gets the same job back
  sealed?: unknown; // values the agent may store but not read (src/auth.ts); kept out of `request`
  level?: string; // the alert level it runs at (src/threat.ts); calm when absent
  addr?: string; // the address it came from, as the thinking budget counts it (src/budget.ts addrKey)
  pin?: string | null; // run on this model, not whose turn it is (src/admin.ts modelChoices)
}

// Joins the identical job already in flight (or the original of a retried idempotent write)
// when there is one. Otherwise `admit`, when given, decides whether a new job may be added:
// it runs inside the transaction, so nothing it counted (the queue, a visitor's jobs in
// flight) can change before the insert. Its refusal comes back instead of a job.
export function enqueue<R>(db: DB, input: EnqueueInput, admit?: () => R | null): { id: string; reused: boolean } | { refused: R } {
  return tx(db, () => {
    if (input.idemKey) {
      const hit = db
        .prepare("SELECT id FROM jobs WHERE idem_key = ? AND created_at > ? LIMIT 1")
        .get(input.idemKey, Date.now() - 24 * 3600_000) as { id: string } | undefined;
      if (hit) return { id: hit.id, reused: true };
    }
    if (input.coalesceKey) {
      const hit = db
        .prepare("SELECT id FROM jobs WHERE coalesce_key = ? AND state IN ('queued','running') LIMIT 1")
        .get(input.coalesceKey) as { id: string } | undefined;
      if (hit) return { id: hit.id, reused: true };
    }
    const no = admit?.() ?? null;
    if (no !== null) return { refused: no };
    const id = newId();
    db.prepare(
      `INSERT INTO jobs (id, kind, state, priority, client, route, coalesce_key, idem_key, request, created_at, sealed, level, addr, pin)
       VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.kind,
      input.priority,
      input.client,
      input.route,
      input.coalesceKey ?? null,
      input.idemKey ?? null,
      JSON.stringify(input.request),
      Date.now(),
      input.sealed ? JSON.stringify(input.sealed) : null,
      input.level ?? "calm",
      input.addr ?? "",
      input.pin ?? null,
    );
    return { id, reused: false };
  });
}

// `release`: what the claiming worker runs (src/releases.ts), recorded on the job.
export function claim(db: DB, worker: string, leaseMs: number, release: string | null = null): JobRow | null {
  const now = Date.now();
  const row = db
    .prepare(
      `UPDATE jobs SET state = 'running', worker = ?, lease_until = ?, started_at = ?, attempts = attempts + 1, release = COALESCE(?, release)
       WHERE id = (SELECT id FROM jobs WHERE state = 'queued' ORDER BY priority, created_at LIMIT 1)
       RETURNING *`,
    )
    .get(worker, now + leaseMs, now, release) as JobRow | undefined;
  return row ?? null;
}

// Where this process runs the loop (config loopHost), recorded on every run it finishes for the
// benchmark on /info. The worker sets it at start.
let loopHost: string | null = null;
export function setLoopHost(host: string | null): void {
  loopHost = host;
}

// A finished job lets go of its sealed values (a password, an address): nothing reads them again.
export function complete(db: DB, id: string, response: HttpResponse, stats: RunStats | null): void {
  db.prepare(
    `UPDATE jobs SET state = 'done', response = ?, status = ?, finished_at = ?, lease_until = NULL, sealed = NULL,
       model = ?, warm = ?, turns = ?, cost_usd = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, model_usage = ?, decoy = ?,
       provider = ?, host = ?
     WHERE id = ?`,
  ).run(
    JSON.stringify(response),
    response.status,
    Date.now(),
    stats?.model ?? null,
    stats ? (stats.warm ? 1 : 0) : null,
    stats?.turns ?? null,
    stats?.cost_usd ?? null,
    stats?.input_tokens ?? null,
    stats?.output_tokens ?? null,
    stats?.cache_read_tokens ?? null,
    stats?.model_usage ? JSON.stringify(stats.model_usage) : null,
    response.decoy ? 1 : null,
    stats?.provider ?? null,
    stats ? loopHost : null,
    id,
  );
}

export function fail(db: DB, id: string, error: string, response: HttpResponse, stats: RunStats | null = null): void {
  db.prepare(
    `UPDATE jobs SET state = 'failed', error = ?, response = ?, status = ?, finished_at = ?, lease_until = NULL, sealed = NULL,
       model = ?, turns = ?, cost_usd = ?, model_usage = ?, provider = ?, host = ? WHERE id = ?`,
  ).run(
    error,
    JSON.stringify(response),
    response.status,
    Date.now(),
    stats?.model ?? null,
    stats?.turns ?? null,
    stats?.cost_usd ?? null,
    stats?.model_usage ? JSON.stringify(stats.model_usage) : null,
    stats?.provider ?? null,
    stats ? loopHost : null,
    id,
  );
}

// Put a job back (worker shutting down, or a write conflict). Gives up after maxAttempts.
export function requeue(db: DB, id: string, reason: string, maxAttempts: number): "queued" | "failed" {
  const row = db.prepare("SELECT attempts FROM jobs WHERE id = ?").get(id) as { attempts: number } | undefined;
  if (!row) return "failed";
  if (row.attempts >= maxAttempts) {
    fail(db, id, `gave up after ${row.attempts} attempts: ${reason}`, errorResponse(503, "Please try again."));
    return "failed";
  }
  db.prepare("UPDATE jobs SET state = 'queued', worker = NULL, lease_until = NULL, error = ? WHERE id = ?").run(reason, id);
  return "queued";
}

// A request the model reading it handed up (src/duress.ts): back in the queue at once, for the
// stronger model at `level`, carrying who handed it up and why. The run that handed it up isn't
// an attempt that failed, so it doesn't use up one: the stronger model gets the same retries as
// any request. Once per job (a handed-up request can't be handed up again), so this can't loop.
// A request handed up runs on the stronger level's models: a model it was asked to run on doesn't follow it.
export function handUpJob(db: DB, id: string, level: string, handup: unknown): void {
  db.prepare("UPDATE jobs SET state = 'queued', worker = NULL, lease_until = NULL, error = NULL, level = ?, handup = ?, pin = NULL, attempts = MAX(0, attempts - 1) WHERE id = ?").run(level, JSON.stringify(handup), id);
}

// Jobs whose worker died mid-run (lease expired) go back in the queue.
export function recoverExpired(db: DB, maxAttempts: number): number {
  const rows = db
    .prepare("SELECT id FROM jobs WHERE state = 'running' AND lease_until < ?")
    .all(Date.now()) as { id: string }[];
  for (const r of rows) requeue(db, r.id, "lease expired", maxAttempts);
  return rows.length;
}

export function renewLeases(db: DB, worker: string, leaseMs: number): void {
  db.prepare("UPDATE jobs SET lease_until = ? WHERE worker = ? AND state = 'running'").run(Date.now() + leaseMs, worker);
}

// Jobs held by a worker process that no longer exists (crashed, OOM-killed,
// rebooted) go back in the queue at once instead of waiting out the lease.
// Worker ids embed the pid; one machine runs one worker service.
export function recoverOrphans(db: DB, self: string, maxAttempts: number): number {
  const rows = db
    .prepare("SELECT id, worker FROM jobs WHERE state = 'running' AND worker IS NOT NULL AND worker != ?")
    .all(self) as { id: string; worker: string }[];
  let n = 0;
  for (const r of rows) {
    const pid = Number(/^worker-(\d+)-/.exec(r.worker)?.[1]);
    if (pid && pidAlive(pid)) continue;
    requeue(db, r.id, `worker ${r.worker} is gone`, maxAttempts);
    n++;
  }
  return n;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

export function getJob(db: DB, id: string): JobRow | null {
  return (db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined) ?? null;
}

export function finishedAmong(db: DB, ids: string[]): JobRow[] {
  if (ids.length === 0) return [];
  const out: JobRow[] = [];
  // Chunk to stay under SQLite's parameter limit.
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push(
      ...(db
        .prepare(`SELECT * FROM jobs WHERE state IN ('done','failed') AND id IN (${chunk.map(() => "?").join(",")})`)
        .all(...chunk) as unknown as JobRow[]),
    );
  }
  return out;
}

export function depth(db: DB): { queued: number; running: number } {
  const r = db
    .prepare(
      "SELECT SUM(state = 'queued') AS queued, SUM(state = 'running') AS running FROM jobs WHERE state IN ('queued','running')",
    )
    .get() as { queued: number | null; running: number | null };
  return { queued: r.queued ?? 0, running: r.running ?? 0 };
}

export function queuedForClient(db: DB, client: string): number {
  const r = db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE client = ? AND state IN ('queued','running')")
    .get(client) as { n: number };
  return r.n;
}

export function prune(db: DB, olderThanMs: number): void {
  const cutoff = Date.now() - olderThanMs;
  db.prepare("DELETE FROM jobs WHERE state IN ('done','failed') AND finished_at < ?").run(cutoff);
  db.prepare("DELETE FROM events WHERE at < ?").run(cutoff);
  db.prepare("DELETE FROM activity WHERE at < ?").run(cutoff);
  db.prepare("DELETE FROM cache WHERE expires_at < ?").run(Date.now());
  db.prepare("DELETE FROM canaries WHERE expires_at < ?").run(Date.now());
  db.prepare("DELETE FROM spend WHERE at < ?").run(cutoff);
  db.prepare("DELETE FROM reflexes WHERE expires_at < ?").run(cutoff);
  db.prepare("DELETE FROM handups WHERE at < ?").run(cutoff);
  // The scoreboard's trips outlive the jobs behind them (src/tripwires.ts): a year and a bit.
  db.prepare("DELETE FROM trips WHERE at < ?").run(Date.now() - 400 * 86_400_000);
  pruneTraps(db);
  // Arena runs that barely started, and past the newest KEEP_RUNS (src/arena.ts). Frozen cards outlive the activity they came from.
  pruneArena(db);
}

export function errorResponse(status: number, message: string): HttpResponse {
  return {
    status,
    content_type: "application/json",
    body: JSON.stringify({ error: message }),
    cache: "none",
  };
}
