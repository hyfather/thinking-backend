import vm from "node:vm";
import { type DB, event } from "./db.ts";
import { log } from "./log.ts";
import type { Txn } from "./store.ts";
import type { HttpResponse, NormalizedRequest } from "./types.ts";

// Compiled handlers: the agent "distils" a route it keeps answering the same
// way into plain JavaScript (propose_handler tool). Lifecycle:
//
//   proposed --(human: ia handlers promote)--> shadow --(promote)--> active
//
// shadow: the agent still answers; the handler runs on the same request
//         against the same state (writes discarded) and the gateway records
//         whether it gave the same answer.
// active: the gateway answers with the handler in well under a millisecond and
//         the model is not called. Any handler error falls back to the agent.
//
// node:vm is not a security boundary, which is why nothing the agent writes
// runs on live traffic before a person has read it and watched its shadow
// match rate.

export interface HandlerRow {
  id: string;
  route: string;
  code: string;
  state: "proposed" | "shadow" | "active" | "rejected";
}

interface Compiled extends HandlerRow {
  script: vm.Script;
  method: string;
  path: string;
}

export class HandlerTable {
  private db: DB;
  private timeoutMs: number;
  private compiled: Compiled[] = [];
  private stamp = "";

  constructor(db: DB, timeoutMs: number) {
    this.db = db;
    this.timeoutMs = timeoutMs;
  }

  refresh(): void {
    const rows = this.db
      .prepare("SELECT id, route, code, state FROM handlers WHERE state IN ('shadow','active') ORDER BY created_at")
      .all() as unknown as HandlerRow[];
    const stamp = rows.map((r) => `${r.id}:${r.state}`).join(",");
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.compiled = [];
    for (const r of rows) {
      try {
        const [method, path] = r.route.split(" ", 2);
        const script = new vm.Script(`"use strict";\n${r.code}\n;handle(__req, __db);`, { filename: `handler-${r.id}.js` });
        this.compiled.push({ ...r, script, method, path });
      } catch (e) {
        log.warn("handler.compile_failed", { id: r.id, error: (e as Error).message });
      }
    }
  }

  match(method: string, pathname: string): { active?: Compiled; shadow?: Compiled } {
    const out: { active?: Compiled; shadow?: Compiled } = {};
    for (const h of this.compiled) {
      if (h.method !== "*" && h.method !== method) continue;
      if (!(h.path.endsWith("*") ? pathname.startsWith(h.path.slice(0, -1)) : pathname === h.path)) continue;
      if (h.state === "active") out.active ??= h;
      else out.shadow ??= h;
    }
    return out;
  }

  run(h: Compiled, req: NormalizedRequest, tx: Txn): HttpResponse {
    // Same return shapes as the agent's db_* tools, so code the agent writes
    // from its own experience of those tools works unchanged.
    const db = {
      query: (sql: string, params?: unknown[]) => ({ rows: clone(tx.query(sql, params ?? []).rows) }),
      get: (table: string, id: string | number) => ({ row: clone(tx.get(table, id)) }),
      insert: (table: string, row: Record<string, unknown>) => ({ ok: true, ...tx.insert(table, clone(row)) }),
      update: (table: string, id: string | number, set: Record<string, unknown>) => tx.update(table, id, clone(set)),
      delete: (table: string, id: string | number) => tx.delete(table, id),
      increment: (table: string, id: string | number, column: string, by?: number) => tx.increment(table, id, column, by ?? 1),
    };
    const ctx = vm.createContext(
      { __req: clone(req), __db: Object.freeze(db) },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const out = h.script.runInContext(ctx, { timeout: this.timeoutMs });
    const r = clone(out) as HttpResponse;
    if (!r || !Number.isInteger(r.status) || typeof r.body !== "string" || typeof r.content_type !== "string") {
      throw new Error("handler returned an invalid response");
    }
    return r;
  }

  recordShadow(id: string, handlerOut: HttpResponse | { error: string }, agentOut: HttpResponse): void {
    const same = "status" in handlerOut && sameResponse(handlerOut, agentOut);
    if (same) this.db.prepare("UPDATE handlers SET shadow_match = shadow_match + 1 WHERE id = ?").run(id);
    else {
      this.db
        .prepare("UPDATE handlers SET shadow_mismatch = shadow_mismatch + 1, last_mismatch = ? WHERE id = ?")
        .run(JSON.stringify({ handler: handlerOut, agent: agentOut }).slice(0, 8000), id);
      event(this.db, "info", "handler.shadow_mismatch", { id });
    }
  }
}

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function normBody(r: HttpResponse): unknown {
  if (r.content_type.includes("json")) {
    try {
      return sortKeys(JSON.parse(r.body));
    } catch {
      /* fall through */
    }
  }
  return r.body;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}

export function sameResponse(a: HttpResponse, b: HttpResponse): boolean {
  return a.status === b.status && JSON.stringify(normBody(a)) === JSON.stringify(normBody(b));
}
