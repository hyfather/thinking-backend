import type { DB } from "./db.ts";
import { depth } from "./queue.ts";

export interface Metrics {
  window_s: number;
  queue: { queued: number; running: number; oldest_queued_age_ms: number };
  jobs: { done: number; failed: number; error_rate: number; coalesced_hits?: number };
  latency_ms: { queue_p50: number; queue_p95: number; run_p50: number; run_p95: number; total_p95: number };
  model: { cost_usd: number; cost_usd_per_hour: number; warm_ratio: number; avg_turns: number; cache_read_ratio: number };
  by_route: { route: string; n: number; failed: number; run_p95: number }[];
  worker: { alive: boolean; heartbeat_age_ms: number | null; model_auth_ok: boolean; data: unknown };
}

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

export function metrics(db: DB, windowS = 300): Metrics {
  const since = Date.now() - windowS * 1000;
  const rows = db
    .prepare(
      `SELECT route, state, created_at, started_at, finished_at, warm, turns, cost_usd, input_tokens, cache_read_tokens
       FROM jobs WHERE kind = 'http' AND finished_at >= ?`,
    )
    .all(since) as {
    route: string;
    state: string;
    created_at: number;
    started_at: number | null;
    finished_at: number;
    warm: number | null;
    turns: number | null;
    cost_usd: number | null;
    input_tokens: number | null;
    cache_read_tokens: number | null;
  }[];
  const allCost = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM jobs WHERE finished_at >= ?").get(since) as { c: number };

  const queueMs = rows.filter((r) => r.started_at).map((r) => r.started_at! - r.created_at);
  const runMs = rows.filter((r) => r.started_at).map((r) => r.finished_at - r.started_at!);
  const totalMs = rows.map((r) => r.finished_at - r.created_at);
  const failed = rows.filter((r) => r.state === "failed").length;
  const withWarm = rows.filter((r) => r.warm !== null);
  const inTok = rows.reduce((a, r) => a + (r.input_tokens ?? 0) + (r.cache_read_tokens ?? 0), 0);
  const cacheTok = rows.reduce((a, r) => a + (r.cache_read_tokens ?? 0), 0);

  const routes = new Map<string, { n: number; failed: number; run: number[] }>();
  for (const r of rows) {
    const e = routes.get(r.route) ?? { n: 0, failed: 0, run: [] };
    e.n++;
    if (r.state === "failed") e.failed++;
    if (r.started_at) e.run.push(r.finished_at - r.started_at);
    routes.set(r.route, e);
  }

  const oldest = db.prepare("SELECT MIN(created_at) AS t FROM jobs WHERE state = 'queued'").get() as { t: number | null };
  const hb = db.prepare("SELECT at, data FROM heartbeats WHERE name = 'worker'").get() as { at: number; data: string } | undefined;
  const hbAge = hb ? Date.now() - hb.at : null;

  return {
    window_s: windowS,
    queue: { ...depth(db), oldest_queued_age_ms: oldest.t ? Date.now() - oldest.t : 0 },
    jobs: { done: rows.length - failed, failed, error_rate: rows.length ? failed / rows.length : 0 },
    latency_ms: {
      queue_p50: pct(queueMs, 50),
      queue_p95: pct(queueMs, 95),
      run_p50: pct(runMs, 50),
      run_p95: pct(runMs, 95),
      total_p95: pct(totalMs, 95),
    },
    model: {
      cost_usd: round(allCost.c),
      cost_usd_per_hour: round((allCost.c * 3600) / windowS),
      warm_ratio: withWarm.length ? withWarm.filter((r) => r.warm).length / withWarm.length : 0,
      avg_turns: rows.length ? rows.reduce((a, r) => a + (r.turns ?? 0), 0) / rows.length : 0,
      cache_read_ratio: inTok ? cacheTok / inTok : 0,
    },
    by_route: [...routes.entries()]
      .map(([route, e]) => ({ route, n: e.n, failed: e.failed, run_p95: pct(e.run, 95) }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 20),
    worker: {
      alive: hbAge !== null && hbAge < 15_000,
      heartbeat_age_ms: hbAge,
      // false while the last credential failure is under 5 minutes old
      model_auth_ok: !(hb && Date.now() - (JSON.parse(hb.data).auth_failed_at ?? 0) < 300_000),
      data: hb ? JSON.parse(hb.data) : null,
    },
  };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;
