import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { clearSessionCookie, hashPassword, type SealedMap, sessionCookie, type SessionUser, verifyPassword } from "./auth.ts";
import { log } from "./log.ts";
import type { AppStore } from "./store.ts";
import type { HttpResponse, NormalizedRequest } from "./types.ts";

// The app's own backend-for-frontend code: site/bff.js, written by the app's
// developers (trusted, reviewed like any code, unlike agent-proposed handlers).
// The gateway runs it before anything is queued, so the agent only gets the
// work that needs it:
//
//   - reads that are pure lookups are answered straight from state (~1 ms)
//   - malformed or invalid input is rejected without a model run
//   - everything that changes state or needs judgement goes to the agent
//
// site/bff.js default-exports { "METHOD /path": fn } (path may end in *).
// fn(ctx) returns a response to answer directly, or undefined to pass the
// request on to the agent. The database is read-only here: writes belong to the
// agent, so every change goes through the queue, moderation and the trace.

export interface BffContext {
  req: NormalizedRequest;
  query: Record<string, string>;
  // Parsed JSON body; undefined if none. bodyError is set when it isn't valid JSON.
  body: unknown;
  bodyError: string | null;
  // Read-only access to the app database (the tables read are tracked, so
  // cached copies of this answer are dropped when one of them changes).
  db: {
    all(sql: string, params?: unknown[]): Record<string, unknown>[];
    one(sql: string, params?: unknown[]): Record<string, unknown> | null;
    get(table: string, id: string | number): Record<string, unknown> | null;
  };
  json(status: number, body: unknown, opts?: { cache?: "public" | "private" | "none"; ttl?: number; headers?: Record<string, string> }): HttpResponse;
  // Who is asking. `user` comes from a session cookie the gateway verified.
  ip: string;
  userAgent: string;
  user: SessionUser | null;
  // Accounts (src/auth.ts). Passwords are hashed and checked here, never by the agent.
  auth: {
    hashPassword(password: string): Promise<string>;
    verifyPassword(password: string, stored: string | null | undefined): Promise<boolean>;
    sessionCookie(user: SessionUser): string; // a set-cookie header value that logs this user in
    clearCookie(): string;
  };
  // Hand the request to the agent with a different body and/or with sealed values:
  // things the agent may store in one named column but cannot read (a password hash).
  // `context`: facts this code worked out with access the agent doesn't have (how many
  // accounts came from the visitor's address, say), shown to the agent as <app_context>,
  // apart from what the visitor sent. Never a secret: the model reads it.
  forward(opts: { body?: unknown; sealed?: SealedMap; context?: Record<string, unknown> }): Forward;
}

export interface Forward {
  forward: true;
  body?: string;
  sealed?: SealedMap;
  context?: Record<string, unknown>;
}
export interface BffCaller {
  ip: string;
  userAgent: string;
  secure: boolean;
  secret: string;
}

type BffOut = HttpResponse | Forward | undefined | null;
type BffFn = (ctx: BffContext) => BffOut | Promise<BffOut>;

interface Route {
  method: string;
  path: string;
  fn: BffFn;
}

export class Bff {
  private routes: Route[] = [];
  private store: AppStore;
  private file: string;

  constructor(store: AppStore, siteDir: string) {
    this.store = store;
    this.file = path.join(siteDir, "bff.js");
  }

  get size(): number {
    return this.routes.length;
  }

  // Load bff.js from another directory from now on: a stored release (src/releases.ts).
  use(dir: string): void {
    this.file = path.join(dir, "bff.js");
  }

  // (Re)load site/bff.js. A broken file leaves the previous routes in place.
  async load(): Promise<void> {
    if (!existsSync(this.file)) {
      this.routes = [];
      return;
    }
    try {
      const mod = await import(`${pathToFileURL(this.file).href}?v=${Date.now()}`);
      const table = (mod.default ?? {}) as Record<string, unknown>;
      const routes: Route[] = [];
      for (const [match, fn] of Object.entries(table)) {
        const m = /^(\*|GET|HEAD|POST|PUT|PATCH|DELETE) (\/\S*)$/.exec(match);
        if (!m || typeof fn !== "function") throw new Error(`bad route "${match}": want "METHOD /path": function`);
        routes.push({ method: m[1], path: m[2], fn: fn as BffFn });
      }
      this.routes = routes;
      log.info("bff.loaded", { routes: routes.map((r) => `${r.method} ${r.path}`) });
    } catch (e) {
      log.error("bff.load_failed", { file: this.file, error: (e as Error).message });
    }
  }

  match(method: string, pathname: string): Route | null {
    const m = method === "HEAD" ? "GET" : method;
    for (const r of this.routes) {
      if (r.method !== "*" && r.method !== m) continue;
      if (r.path.endsWith("*") ? pathname.startsWith(r.path.slice(0, -1)) : pathname === r.path) return r;
    }
    return null;
  }

  // Returns the response (with the namespaces it read), or null to hand the request to the agent.
  // `req.body` here is the body as sent (the gateway queues and logs a redacted copy).
  async run(route: Route, req: NormalizedRequest, caller: BffCaller): Promise<{ response: HttpResponse; deps: string[] } | Forward | null> {
    let body: unknown;
    let bodyError: string | null = null;
    if (req.body !== null && req.body !== "") {
      try {
        body = JSON.parse(req.body);
      } catch (e) {
        bodyError = (e as Error).message;
      }
    }
    const tx = this.store.txn(true, true); // trusted: may read hidden columns (to check a password)
    const ctx: BffContext = {
      req,
      query: req.query,
      body,
      bodyError,
      db: {
        all: (sql, params) => tx.query(sql, params ?? [], 10_000).rows,
        one: (sql, params) => tx.query(sql, params ?? [], 1).rows[0] ?? null,
        get: (table, id) => tx.get(table, id),
      },
      json: (status, b, opts = {}) => ({
        status,
        content_type: "application/json",
        body: JSON.stringify(b),
        cache: opts.cache ?? "none",
        cache_ttl_s: opts.ttl ?? 0,
        ...(opts.headers ? { headers: opts.headers } : {}),
      }),
      ip: caller.ip,
      userAgent: caller.userAgent,
      user: req.user ?? null,
      auth: {
        hashPassword,
        verifyPassword,
        sessionCookie: (user) => sessionCookie(user, caller.secret, caller.secure),
        clearCookie: clearSessionCookie,
      },
      forward: (opts) => ({
        forward: true,
        ...(opts.body !== undefined ? { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) } : {}),
        sealed: opts.sealed,
        ...(opts.context && typeof opts.context === "object" && !Array.isArray(opts.context) ? { context: opts.context } : {}),
      }),
    };
    const out = await route.fn(ctx);
    if (out === undefined || out === null) return null;
    if ("forward" in out) return out;
    if (!Number.isInteger(out.status) || typeof out.body !== "string" || typeof out.content_type !== "string") {
      throw new Error("bff returned an invalid response");
    }
    return { response: out, deps: Object.keys(tx.deps) };
  }
}
