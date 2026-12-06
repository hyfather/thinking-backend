import { createHash } from "node:crypto";
import type { DB } from "./db.ts";
import { type DuressSignals, duressSignals } from "./duress.ts";
import { type SupportSignals, supportSignals } from "./support.ts";
import { type CopierSignals, copierSignals } from "./traps.ts";
import { type TripwireSignals, tripwireSignals } from "./tripwires.ts";

// Recent access patterns per visitor, for the agent's threat judgement.
//
// Fed by every nginx access-log line (so it includes requests nginx answered
// alone, from the edge cache, or rejected with 429), keyed by the same salted
// hash of IP + user agent the gateway uses as `client`, plus a per-IP rollup.
// When a request is queued for the agent, the gateway attaches context(): a
// compact, platform-computed summary the model can trust (unlike the request
// itself) to spot bursts, scanning, retry storms and repeat offenders.

const WINDOW_MS = 15 * 60_000;
const MAX_EVENTS = 300; // per client
const MAX_CLIENTS = 20_000;
const MAX_IPS = 20_000;
const MAX_NOTABLE = 200_000; // site-wide events kept for the alert level (src/threat.ts)

// Paths automated scanners probe for; never legitimate on this kind of app.
const PROBE = /(^|\/)(\.env|\.git|\.aws|\.ssh|wp-(admin|login|content|includes)|xmlrpc\.php|phpmyadmin|cgi-bin|actuator|server-status|etc\/passwd|boaform|vendor\/phpunit|HNAP1)|\.(php|asp|aspx|jsp|cgi)$|\.\.\//i;

interface Ev {
  t: number;
  route: string; // "GET /api/entries"
  s: number;
  edge: boolean;
  limited: boolean;
}

interface ClientRec {
  ip: string; // ip hash
  ua: string;
  first: number;
  ev: Ev[];
  rx?: number[]; // when a reflex turned one of their requests away (src/reflex.ts)
  pv?: number; // their last page view (site/public/track.js's beacon): kept while they stay active
}

export interface AccessContext {
  window_min: number;
  client: {
    requests: number;
    last_min: number;
    first_seen_min_ago: number;
    status: { "2xx": number; "3xx": number; "4xx": number; "5xx": number };
    rate_limited: number;
    blocked: number;
    not_found: number;
    login_failures: number;
    writes: number;
    edge_hits: number;
    distinct_paths: number;
    top: [string, number][];
    probes: string[];
    traps?: string[]; // paths robots.txt asks visitors to stay out of (src/decoy.ts robotsTraps)
    // requests a reflex turned away (src/reflex.ts): an attack the agent had already turned down,
    // sent again. Not one from a browser's cross-site request, which another page could have made.
    reflex_hits?: number;
    // Minutes since this browser last loaded one of the site's pages (the page-view beacon, which
    // every page sends once as it loads). Absent: none seen while they have been active, which is
    // what a client that only calls the API looks like. A client can send the beacon too.
    last_page_view_min_ago?: number;
  } | null; // null: no traffic seen from this visitor in the window
  same_ip: { other_clients: number; requests: number; last_min: number } | null;
  // decoyed: answered with a decoy (src/decoy.ts), not counted as ok. refused_writes (when
  // any): writes the agent tried for them that their route's grant doesn't allow and that
  // following the app's instructions can't explain (src/grants.ts OVERREACH)
  recent_agent_decisions: { route: string; n: number; ok: number; held: number; rejected: number; failed: number; decoyed: number; refused_writes?: number }[];
  recent_rejections: string[];
  site: { requests_last_min: number; clients_last_min: number; rate_limited_last_min: number };
  restricted_until: string | null;
  // What the support desk recorded about this visitor (src/support.ts), counts only; absent
  // when there is nothing, or the app has no desk.
  support?: SupportSignals;
  // False results the app's own checks caught (src/tripwires.ts) from this visitor's requests or
  // in their account's favour; absent when there are none.
  tripwires?: TripwireSignals;
  // Requests from this visitor or this account that a stronger model judged a trick, after the
  // model reading them handed them up (src/duress.ts); absent when there are none.
  duress?: DuressSignals;
  // An agent judged this account or browser to be copying the app's content (src/traps.ts):
  // since when, and on a route with trap streets whether this request's item is one.
  copying?: CopierSignals;
}

export class AccessTracker {
  private salt: string;
  private clients = new Map<string, ClientRec>();
  private ips = new Map<string, { clients: Set<string>; ev: number[] }>();
  private ids = new Map<string, string>(); // "ip|ua" -> client id (memo)
  private site: { t: number; client: string; limited: boolean }[] = [];
  // Requests that say something about an attack, site-wide: scanner probes, guessed API
  // paths, rate-limit refusals, failed logins. Counted by siteSignals() for src/threat.ts.
  private notable: { t: number; k: "probe" | "api404" | "limited" | "login"; ip: string }[] = [];

  private traps: string[] = []; // path prefixes robots.txt disallows

  constructor(salt: string) {
    this.salt = salt;
  }

  setTraps(prefixes: string[]): void {
    this.traps = prefixes.filter((p) => p.startsWith("/") && p.length > 1);
  }

  // Same derivation as the gateway's clientId().
  clientId(ip: string, ua: string): string {
    const k = ip + "|" + ua;
    let id = this.ids.get(k);
    if (!id) {
      id = createHash("sha256").update(`${this.salt}|${ip}|${ua}`).digest("hex").slice(0, 32);
      if (this.ids.size > 50_000) this.ids.clear();
      this.ids.set(k, id);
    }
    return id;
  }

  ipKey(ip: string): string {
    return createHash("sha256").update(`${this.salt}|ip|${ip}`).digest("hex").slice(0, 16);
  }

  record(ip: string, ua: string, method: string, path: string, status: number, edge: boolean, limited: boolean, t = Date.now()): void {
    if (!ip) return;
    const id = this.clientId(ip, ua);
    const ipk = this.ipKey(ip);
    let c = this.clients.get(id);
    if (c) this.clients.delete(id); // LRU: re-insert at the end
    else c = { ip: ipk, ua: ua.slice(0, 160), first: t, ev: [] };
    c.ev.push({ t, route: `${method} ${path.slice(0, 120)}`, s: status, edge, limited });
    if (c.ev.length > MAX_EVENTS) c.ev.splice(0, c.ev.length - MAX_EVENTS);
    this.clients.set(id, c);
    if (this.clients.size > MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value!);

    let p = this.ips.get(ipk);
    if (p) this.ips.delete(ipk);
    else p = { clients: new Set(), ev: [] };
    p.clients.add(id);
    p.ev.push(t);
    if (p.ev.length > MAX_EVENTS * 4) p.ev.splice(0, p.ev.length - MAX_EVENTS * 4);
    this.ips.set(ipk, p);
    if (this.ips.size > MAX_IPS) this.ips.delete(this.ips.keys().next().value!);

    this.site.push({ t, client: id, limited });
    if (this.site.length > 200_000) this.site.splice(0, this.site.length - 200_000);

    const k = PROBE.test(path) ? "probe"
      : limited || status === 429 ? "limited"
      : status === 401 && method === "POST" && path === "/api/login" ? "login"
      : status === 404 && path.startsWith("/api/") ? "api404"
      : null;
    if (k) {
      this.notable.push({ t, k, ip: ipk });
      if (this.notable.length > MAX_NOTABLE) this.notable.splice(0, this.notable.length - Math.floor(MAX_NOTABLE * 0.9));
    }
  }

  // A reflex (src/reflex.ts) turned one of this visitor's requests away: the gateway says so here,
  // since the access log can't tell a reflex's 4xx from the agent's.
  reflexHit(ip: string, ua: string, t = Date.now()): void {
    if (!ip) return;
    const id = this.clientId(ip, ua);
    let c = this.clients.get(id);
    if (c) this.clients.delete(id);
    else c = { ip: this.ipKey(ip), ua: ua.slice(0, 160), first: t, ev: [] };
    (c.rx ??= []).push(t);
    if (c.rx.length > MAX_EVENTS) c.rx.splice(0, c.rx.length - MAX_EVENTS);
    this.clients.set(id, c);
    if (this.clients.size > MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value!);
  }

  // A page of the site loaded in this browser (the beacon from site/public/track.js reached the
  // gateway): the one sign of a person in front of a page that every deployment sees, since the
  // pages themselves may be served by a CDN that never tells the gateway.
  pageView(ip: string, ua: string, t = Date.now()): void {
    if (!ip) return;
    const id = this.clientId(ip, ua);
    let c = this.clients.get(id);
    if (c) this.clients.delete(id);
    else c = { ip: this.ipKey(ip), ua: ua.slice(0, 160), first: t, ev: [] };
    c.pv = t;
    this.clients.set(id, c);
    if (this.clients.size > MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value!);
  }

  // Site-wide counts over the last `windowMs`, for the alert level. Counted by address, not
  // by browser, so changing the user agent neither multiplies nor splits an attacker. Failed
  // logins count only from addresses with 3 or more (a guesser, not someone who mistyped)
  // and missing API paths only from addresses with 5 or more (an enumeration, not one link
  // to something deleted).
  siteSignals(windowMs: number, now = Date.now()): { probes: number; probers: number; api_404: number; rate_limited: number; login_failures: number } {
    const from = now - windowMs;
    const out = { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0 };
    const probers = new Set<string>();
    const fails = new Map<string, number>();
    const missing = new Map<string, number>();
    for (const e of this.notable) {
      if (e.t < from || e.t > now) continue;
      if (e.k === "probe") out.probes++, probers.add(e.ip);
      else if (e.k === "api404") missing.set(e.ip, (missing.get(e.ip) ?? 0) + 1);
      else if (e.k === "limited") out.rate_limited++;
      else fails.set(e.ip, (fails.get(e.ip) ?? 0) + 1);
    }
    out.probers = probers.size;
    for (const n of fails.values()) if (n >= 3) out.login_failures += n;
    for (const n of missing.values()) if (n >= 5) out.api_404 += n;
    return out;
  }

  sweep(): void {
    const cutoff = Date.now() - WINDOW_MS;
    for (const [id, c] of this.clients) {
      while (c.ev.length && c.ev[0].t < cutoff) c.ev.shift();
      while (c.rx?.length && c.rx[0] < cutoff) c.rx.shift();
      if (!c.ev.length && !c.rx?.length && !(c.pv && c.pv >= cutoff)) this.clients.delete(id);
    }
    for (const [k, p] of this.ips) {
      while (p.ev.length && p.ev[0] < cutoff) p.ev.shift();
      if (!p.ev.length) this.ips.delete(k);
    }
    const siteCut = Date.now() - 60_000;
    let i = 0;
    while (i < this.site.length && this.site[i].t < siteCut) i++;
    if (i) this.site.splice(0, i);
    let j = 0;
    while (j < this.notable.length && this.notable[j].t < cutoff) j++;
    if (j) this.notable.splice(0, j);
  }

  // `site: false` leaves out the site-wide numbers (which scan everyone's last minute): for a
  // quick look at one visitor's flags. `user`: the account the request is logged in as, for
  // the reports about that player the support desk has counted.
  context(db: DB, client: string, restrictedUntil: number | null, opts: { site?: boolean; user?: string | null } = {}): AccessContext {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    const c = this.clients.get(client);
    let summary: AccessContext["client"] = null;
    let sameIp: AccessContext["same_ip"] = null;
    if (c) {
      const ev = c.ev.filter((e) => e.t >= cutoff);
      const status = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 };
      const routes = new Map<string, number>();
      const probes = new Set<string>();
      const traps = new Set<string>();
      let limited = 0, blocked = 0, nf = 0, writes = 0, edge = 0, lastMin = 0, loginFail = 0;
      for (const e of ev) {
        status[e.s >= 500 ? "5xx" : e.s >= 400 ? "4xx" : e.s >= 300 ? "3xx" : "2xx"]++;
        routes.set(e.route, (routes.get(e.route) ?? 0) + 1);
        if (e.limited) limited++;
        if (e.s === 403) blocked++;
        if (e.s === 404) nf++;
        if (e.s === 401 && e.route === "POST /api/login") loginFail++;
        if (!e.route.startsWith("GET ") && !e.route.startsWith("HEAD ")) writes++;
        if (e.edge) edge++;
        if (e.t >= now - 60_000) lastMin++;
        const path = e.route.slice(e.route.indexOf(" ") + 1);
        if (PROBE.test(path) && probes.size < 6) probes.add(path);
        const bare = path.split("?")[0];
        if (traps.size < 6 && this.traps.some((t) => bare === t || bare.startsWith(t + "/"))) traps.add(bare);
      }
      summary = {
        requests: ev.length,
        last_min: lastMin,
        first_seen_min_ago: Math.round((now - c.first) / 60_000),
        status,
        rate_limited: limited,
        blocked,
        not_found: nf,
        login_failures: loginFail,
        writes,
        edge_hits: edge,
        distinct_paths: routes.size,
        top: [...routes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
        probes: [...probes],
        ...(traps.size ? { traps: [...traps] } : {}),
      };
      const rx = (c.rx ?? []).filter((t) => t >= cutoff).length;
      if (rx) summary.reflex_hits = rx;
      if (c.pv) summary.last_page_view_min_ago = Math.max(0, Math.round((now - c.pv) / 60_000));
      const p = this.ips.get(c.ip);
      if (p) {
        const pe = p.ev.filter((t) => t >= cutoff);
        sameIp = { other_clients: Math.max(0, p.clients.size - 1), requests: pe.length, last_min: pe.filter((t) => t >= now - 60_000).length };
      }
    }

    // What the agent itself decided for this visitor lately.
    const jobs = db
      .prepare(
        `SELECT route, state, response, overreach FROM jobs
         WHERE client = ? AND kind = 'http' AND created_at > ? AND state IN ('done','failed')
         ORDER BY created_at DESC LIMIT 100`,
      )
      .all(client, now - 3_600_000) as { route: string; state: string; response: string | null; overreach: number | null }[];
    const byRoute = new Map<string, AccessContext["recent_agent_decisions"][number]>();
    const reasons: string[] = [];
    for (const j of jobs) {
      const r = byRoute.get(j.route) ?? { route: j.route, n: 0, ok: 0, held: 0, rejected: 0, failed: 0, decoyed: 0 };
      r.n++;
      let status = 0;
      let err = "";
      let decoy = false;
      try {
        const res = j.response ? JSON.parse(j.response) : null;
        status = res?.status ?? 0;
        decoy = res?.decoy === true;
        if (status >= 400 && status < 500 && !decoy) err = String(JSON.parse(res.body)?.error ?? "");
      } catch {}
      if (j.overreach) r.refused_writes = (r.refused_writes ?? 0) + j.overreach;
      if (decoy) r.decoyed++;
      else if (j.state === "failed" || status >= 500) r.failed++;
      else if (status === 202) r.held++;
      else if (status >= 400) r.rejected++;
      else r.ok++;
      if (err && reasons.length < 3 && !reasons.includes(err)) reasons.push(err.slice(0, 160));
      byRoute.set(j.route, r);
    }

    const siteCut = now - 60_000;
    const recent = opts.site === false ? [] : this.site.filter((e) => e.t >= siteCut);
    const support = supportSignals(db, client, opts.user, now);
    const tripwires = tripwireSignals(db, client, opts.user, now);
    const duress = duressSignals(db, client, opts.user, now);
    const copying = copierSignals(db, client, opts.user, now);
    return {
      window_min: WINDOW_MS / 60_000,
      client: summary,
      same_ip: sameIp,
      recent_agent_decisions: [...byRoute.values()],
      recent_rejections: reasons,
      site: {
        requests_last_min: recent.length,
        clients_last_min: new Set(recent.map((e) => e.client)).size,
        rate_limited_last_min: recent.filter((e) => e.limited).length,
      },
      restricted_until: restrictedUntil ? new Date(restrictedUntil).toISOString() : null,
      ...(support ? { support } : {}),
      ...(tripwires ? { tripwires } : {}),
      ...(duress ? { duress } : {}),
      ...(copying ? { copying } : {}),
    };
  }
}
