import { createHash } from "node:crypto";
import type { DB } from "./db.ts";
import type { HttpResponse } from "./types.ts";

// The gateway's response cache, shared by all clients, for responses the agent
// marked cache: "public". Entries are coherent with state: each records the
// epoch of every app table its run read, and stops being served as soon as one
// of those tables is written. Routes marked stale_ok skip that check and
// live for their TTL (for expensive answers where a slightly old one is fine).
//
// nginx caches the same responses at the edge by TTL only; a client that just
// wrote gets a short cookie that makes nginx bypass its cache for them.

export function cacheKey(method: string, path: string, query: Record<string, string>): string {
  const q = Object.keys(query)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
    .join("&");
  return createHash("sha256").update(`${method === "HEAD" ? "GET" : method} ${path}?${q}`).digest("hex");
}

// `epochs` returns the current epoch of each app table (AppStore.epochs).
export function cacheGet(db: DB, key: string, epochs: (tables: string[]) => Record<string, number>): { response: HttpResponse; age_s: number } | null {
  const row = db.prepare("SELECT response, expires_at, deps FROM cache WHERE key = ?").get(key) as
    | { response: string; expires_at: number; deps: string }
    | undefined;
  if (!row || row.expires_at <= Date.now()) return null;
  const deps = JSON.parse(row.deps) as Record<string, number>;
  const now = epochs(Object.keys(deps));
  for (const ns of Object.keys(deps)) if (now[ns] !== deps[ns]) return null;
  const response = JSON.parse(row.response) as HttpResponse & { stored_at?: number };
  return { response, age_s: Math.floor((Date.now() - (response.stored_at ?? Date.now())) / 1000) };
}

export function cachePut(db: DB, key: string, response: HttpResponse, ttlS: number, deps: Record<string, number> = {}): void {
  if (ttlS <= 0) return;
  db.prepare(
    `INSERT INTO cache (key, response, expires_at, deps) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET response = excluded.response, expires_at = excluded.expires_at, deps = excluded.deps`,
  ).run(key, JSON.stringify({ ...response, stored_at: Date.now() }), Date.now() + ttlS * 1000, JSON.stringify(deps));
}

export function cacheInvalidateAll(db: DB): void {
  db.exec("DELETE FROM cache");
}
