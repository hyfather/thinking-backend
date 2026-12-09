import type { AccessContext } from "./access.ts";
import { type DB, event, heartbeat } from "./db.ts";
import { log } from "./log.ts";

// Alert levels: how much intelligence the site spends on a request right now.
//
// The essay behind this repo calls loop speed an app's refresh rate, and says it should
// not be fixed: most of the time the loop idles at a cheap, comfortable rate, and when
// the access logs show an attack starting it ratchets up, spending the extra budget on a
// stronger model as well as more runs. Here that is three levels:
//
//   calm      the models in site/models.json; the ops agent every IA_OPS_INTERVAL_S
//   elevated  models.json "levels.elevated": a stronger model, ops checks more often
//   attack    models.json "levels.attack": stronger again, ops checks more often still
//
// The gateway sees every request (nginx's access log, or the requests themselves when
// nothing is in front of it), so it keeps the score. Every 2 seconds it counts the last
// 5 minutes of scanner probes, guessed API paths, rate-limit refusals, failed logins, the
// visitors the agents restricted or banned, canary tokens sent back from a decoy, false
// results the app's own checks caught (src/tripwires.ts) and the addresses whose requests a
// stronger model judged a trick after the model reading them handed them up (src/duress.ts:
// judgement, not counting), and compares them with RULES. The level
// goes up the moment a threshold is crossed and comes down one step at a time, after 5
// quiet minutes each. A visitor whose own traffic looks wrong is handled one level above
// everyone else.
//
// The trigger is a reflex, not a judge: these counts decide how much model a request
// gets, never what it is allowed to do. The model reading the request decides that.

export const LEVELS = ["calm", "elevated", "attack"] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (v: unknown): v is Level => typeof v === "string" && (LEVELS as readonly string[]).includes(v);
export const rank = (l: Level): number => LEVELS.indexOf(l);
export const higher = (a: Level, b: Level): Level => (rank(a) >= rank(b) ? a : b);
export const oneAbove = (l: Level): Level => LEVELS[Math.min(LEVELS.length - 1, rank(l) + 1)];
export const levelName = (l: Level): string => ({ calm: "Calm", elevated: "Elevated", attack: "Under attack" })[l];

export const WINDOW_MS = 5 * 60_000; // signals are counted over this
export const COOLDOWN_MS = 5 * 60_000; // quiet time before the level steps down one
export const ASSESS_MS = 2_000;
// Requests in the access window (15 min) that a reflex turned away (src/reflex.ts): from this
// many on, a visitor is flagged. One can be bad luck; a second is someone sending it again.
export const REFLEX_FLAG_HITS = 2;

export interface Signals {
  probes: number; // requests for scanner paths: /.env, /wp-login.php, ../ and the like
  probers: number; // distinct addresses sending them
  api_404: number; // requests for API paths that don't exist, from addresses with 5 or more
  rate_limited: number; // requests refused for rate (nginx's limits, the gateway's per-visitor cap)
  login_failures: number; // wrong passwords from addresses with 3 or more of them (guesses, not typos)
  restricted: number; // visitors the request agent turned away (restrict_client)
  banned: number; // addresses banned at the edge, by the ops agent or the operator
  canaries: number; // distinct fake secrets from decoys sent back (src/decoy.ts): proof, not a guess
  tripped: number; // agent runs that wrote something the app's own checks say is false (src/tripwires.ts): proof too
  duress: number; // addresses whose request the strongest model judged a trick, after the model reading it handed it up (src/duress.ts)
}
export type TrafficSignals = Omit<Signals, "restricted" | "banned" | "canaries" | "tripped" | "duress">;

type Kind = "scanning" | "flooding" | "guessing" | "verdict";
type Rule = { key: keyof Signals; kind: Kind; what: [string, string]; elevated: number; attack: number };
// Counts over the last 5 minutes. Background noise (the odd scanner that tries /.env on
// every address on the internet, players who mistype a password) stays calm.
const BASE_RULES: Rule[] = [
  { key: "probes", kind: "scanning", what: ["scanner probe", "scanner probes"], elevated: 20, attack: 200 },
  { key: "probers", kind: "scanning", what: ["address probing for scanner paths", "addresses probing for scanner paths"], elevated: 3, attack: 8 },
  { key: "api_404", kind: "scanning", what: ["request for an API path that doesn't exist", "requests for API paths that don't exist"], elevated: 40, attack: 400 },
  { key: "rate_limited", kind: "flooding", what: ["request refused for rate", "requests refused for rate"], elevated: 30, attack: 300 },
  { key: "login_failures", kind: "guessing", what: ["password guess", "password guesses"], elevated: 10, attack: 100 },
  { key: "restricted", kind: "verdict", what: ["visitor blocked by the agent", "visitors blocked by the agent"], elevated: 1, attack: 3 },
  { key: "banned", kind: "verdict", what: ["address banned", "addresses banned"], elevated: 1, attack: 2 },
  { key: "canaries", kind: "verdict", what: ["canary token sent back", "canary tokens sent back"], elevated: 1, attack: 2 },
  // A model in the loop was talked into (or slipped into) a false result: the defence itself
  // failed once, so everyone gets a stronger model for a while.
  { key: "tripped", kind: "verdict", what: ["false result a tripwire caught", "false results tripwires caught"], elevated: 1, attack: 3 },
  // The models' own judgement: the cheap one suspected a trick, the strong one agreed. Counted by
  // address, so one attacker raises their own level (visitorFlags), not everyone's; tricks from
  // several addresses at once are an attack on the model itself.
  { key: "duress", kind: "verdict", what: ["address caught trying to trick the model", "addresses caught trying to trick the model"], elevated: 2, attack: 5 },
];

// IA_ALERT_SCALE (default 1, at most 100) multiplies the thresholds that count a crowd:
// scanner probes, guessed paths, rate refusals, failed logins, visitors the agents blocked,
// addresses caught trying a trick. Set it for a launch, when hundreds of curious visitors
// poking at the site (a prompt injection here, a /.env there) aren't an attack on it, and
// shouldn't move every request to the priciest model. It never touches the proofs (a canary
// sent back, a tripwire's false result, an address banned), which mean the defence failed,
// nor a visitor's own flags (visitorFlags): one visitor misbehaving still gets the stronger
// model and the smaller allowance. Read from the environment here, not src/config.ts,
// which imports this file.
const CROWD: ReadonlySet<keyof Signals> = new Set(["probes", "probers", "api_404", "rate_limited", "login_failures", "restricted", "duress"]);
export function alertScale(v: string | undefined): number {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= 1 ? Math.min(100, n) : 1;
}
export function scaleRules(rules: readonly Rule[], scale: number): Rule[] {
  return rules.map((r) => (scale === 1 || !CROWD.has(r.key) ? r : { ...r, elevated: Math.ceil(r.elevated * scale), attack: Math.ceil(r.attack * scale) }));
}
export const ALERT_SCALE = alertScale(process.env.IA_ALERT_SCALE);
export const RULES: readonly Rule[] = scaleRules(BASE_RULES, ALERT_SCALE);

// One threshold crossed: `n` of `key`, which reaches `level` at `at`.
export interface Reason {
  key: keyof Signals | "several";
  n: number;
  level: Level;
  at: number;
}
export function reasonText(r: Reason): string {
  if (r.key === "several") return "scanning, flooding and password guessing, more than one at once";
  const rule = RULES.find((x) => x.key === r.key);
  return rule ? `${r.n} ${rule.what[r.n === 1 ? 0 : 1]}` : `${r.n} ${r.key}`;
}

// What the signals say right now, before any cool-down.
export function judge(s: Signals): { level: Level; why: Reason[] } {
  const why: Reason[] = [];
  const kinds = new Set<Kind>();
  let level: Level = "calm";
  for (const r of RULES) {
    const n = Number(s[r.key]) || 0;
    const reached: Level | null = n >= r.attack ? "attack" : n >= r.elevated ? "elevated" : null;
    if (!reached) continue;
    why.push({ key: r.key, n, level: reached, at: reached === "attack" ? r.attack : r.elevated });
    level = higher(level, reached);
    if (r.kind !== "verdict") kinds.add(r.kind);
  }
  // An attack on several fronts at once is an attack, whatever each front adds up to.
  if (level === "elevated" && kinds.size >= 2) {
    level = "attack";
    why.push({ key: "several", n: kinds.size, level: "attack", at: 2 });
  }
  return { level, why: why.sort((a, b) => rank(b.level) - rank(a.level)) };
}

// The level the signals have put the site at, with its cool-down.
export interface AutoState {
  level: Level;
  since: number;
  quiet_since: number | null; // the signals have been below `level` since then
  why: Reason[]; // what raised it (kept while it cools down)
}

// Up at once, down one step per quiet stretch: a burst raises the level immediately, and
// an attacker who pauses for a minute finds it still raised when they come back.
export function step(prev: AutoState, now: { level: Level; why: Reason[] }, t: number, cooldownMs = COOLDOWN_MS): AutoState {
  const d = rank(now.level) - rank(prev.level);
  if (d > 0) return { level: now.level, since: t, quiet_since: null, why: now.why };
  if (d === 0) return { ...prev, quiet_since: null, why: now.why };
  const quiet = prev.quiet_since ?? t;
  if (t - quiet < cooldownMs) return { ...prev, quiet_since: quiet };
  const level = LEVELS[rank(prev.level) - 1];
  const settled = level === now.level;
  return { level, since: t, quiet_since: settled ? null : t, why: settled ? now.why : prev.why };
}

// ---------- held levels: the operator's pin and the ops agent's floor ----------
//
// `ia alert attack 30` pins the level (up or down) for that long; the ops agent can raise
// a floor with its raise_alert tool, which the signals can still go above. Both are rows
// in the knobs table and expire by themselves.

export interface Hold {
  level: Level;
  until: number;
  by: string;
  reason: string;
  at: number;
}
const HOLD_KNOB = { pin: "alert_pin", floor: "alert_floor" } as const;

export function readHold(db: DB, which: keyof typeof HOLD_KNOB, now = Date.now()): Hold | null {
  const row = db.prepare("SELECT value FROM knobs WHERE name = ?").get(HOLD_KNOB[which]) as { value: string } | undefined;
  if (!row) return null;
  try {
    const h = JSON.parse(row.value) as Hold;
    return h && isLevel(h.level) && Number(h.until) > now ? h : null;
  } catch {
    return null;
  }
}

export function writeHold(db: DB, which: keyof typeof HOLD_KNOB, hold: Omit<Hold, "at"> | null, now = Date.now()): void {
  if (!hold) {
    db.prepare("DELETE FROM knobs WHERE name = ?").run(HOLD_KNOB[which]);
    return;
  }
  db.prepare(
    "INSERT INTO knobs (name, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
  ).run(HOLD_KNOB[which], JSON.stringify({ ...hold, at: now }), now, hold.by);
}

export type Source = "signals" | "ops" | "operator";
export function combine(auto: Level, pin: Hold | null, floor: Hold | null): { level: Level; source: Source } {
  if (pin) return { level: pin.level, source: "operator" };
  if (floor && rank(floor.level) > rank(auto)) return { level: floor.level, source: "ops" };
  return { level: auto, source: "signals" };
}

// ---------- the assessment the gateway publishes every 2 seconds ----------

export interface Assessment {
  at: number;
  level: Level; // what agent runs get now (before a visitor's own adjustment)
  since: number;
  source: Source;
  auto: AutoState; // where the signals alone have put it
  now: Level; // what the signals say this moment
  signals: Signals;
  window_s: number;
  steps_down_at: number | null; // when `auto` drops a step if it stays quiet
  pin: Hold | null;
  floor: Hold | null;
}

export function calmAssessment(t = Date.now()): Assessment {
  return {
    at: t,
    level: "calm",
    since: t,
    source: "signals",
    auto: { level: "calm", since: t, quiet_since: null, why: [] },
    now: "calm",
    signals: { probes: 0, probers: 0, api_404: 0, rate_limited: 0, login_failures: 0, restricted: 0, banned: 0, canaries: 0, tripped: 0, duress: 0 },
    window_s: WINDOW_MS / 1000,
    steps_down_at: null,
    pin: null,
    floor: null,
  };
}

// The last published assessment (the worker reads it; a stale one keeps its level).
export function readAssessment(db: DB): Assessment {
  try {
    const row = db.prepare("SELECT data FROM heartbeats WHERE name = 'alert'").get() as { data: string } | undefined;
    const a = row ? (JSON.parse(row.data) as Assessment) : null;
    if (a && isLevel(a.level)) return a;
  } catch {
    /* fall through */
  }
  return calmAssessment(0);
}

export class AlertMonitor {
  private db: DB;
  private traffic: (now: number) => TrafficSignals;
  private cooldownMs: number;
  private auto: AutoState;
  private last: Assessment;

  constructor(db: DB, traffic: (now: number) => TrafficSignals, opts: { cooldownMs?: number; now?: number } = {}) {
    this.db = db;
    this.traffic = traffic;
    this.cooldownMs = opts.cooldownMs ?? COOLDOWN_MS;
    const t = opts.now ?? Date.now();
    // A restart keeps a raised level: an attacker gains nothing by making the gateway restart.
    const prev = readAssessment(db);
    const fresh = prev.at > 0 && t - prev.at < this.cooldownMs;
    this.auto = fresh ? prev.auto : { level: "calm", since: t, quiet_since: null, why: [] };
    this.last = fresh ? prev : calmAssessment(t);
  }

  get current(): Assessment {
    return this.last;
  }

  assess(t = Date.now()): Assessment {
    let verdicts = { restricted: 0, banned: 0, canaries: 0, tripped: 0, duress: 0 };
    try {
      const rows = this.db
        .prepare("SELECT kind, COUNT(*) AS n FROM events WHERE at > ? AND kind IN ('client.restricted', 'ip.banned') GROUP BY kind")
        .all(t - WINDOW_MS) as { kind: string; n: number }[];
      for (const r of rows) verdicts = { ...verdicts, [r.kind === "ip.banned" ? "banned" : "restricted"]: r.n };
      // Distinct canaries: one sent again under new user agents is still one.
      verdicts.canaries = (this.db
        .prepare("SELECT COUNT(DISTINCT json_extract(data, '$.canary')) AS n FROM events WHERE kind = 'canary.tripped' AND at > ?")
        .get(t - WINDOW_MS) as { n: number }).n;
      // Agent runs a tripwire caught (one event per run, however many rows it made false).
      verdicts.tripped = (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'tripwire.tripped' AND at > ?").get(t - WINDOW_MS) as { n: number }).n;
      // Addresses whose request a stronger model judged a trick (src/duress.ts trickAddresses).
      verdicts.duress = (this.db
        .prepare("SELECT COUNT(DISTINCT CASE WHEN addr <> '' THEN addr ELSE client END) AS n FROM handups WHERE verdict = 'trick' AND decided_at > ?")
        .get(t - WINDOW_MS) as { n: number }).n;
    } catch (e) {
      log.warn("alert.events_failed", { error: (e as Error).message });
    }
    const signals: Signals = { ...this.traffic(t), ...verdicts };
    const now = judge(signals);
    this.auto = step(this.auto, now, t, this.cooldownMs);
    const pin = readHold(this.db, "pin", t);
    const floor = readHold(this.db, "floor", t);
    const eff = combine(this.auto.level, pin, floor);
    const prev = this.last;
    const changed = eff.level !== prev.level;
    this.last = {
      at: t,
      level: eff.level,
      since: changed ? t : prev.since,
      source: eff.source,
      auto: this.auto,
      now: now.level,
      signals,
      window_s: WINDOW_MS / 1000,
      steps_down_at: this.auto.quiet_since !== null ? this.auto.quiet_since + this.cooldownMs : null,
      pin,
      floor,
    };
    try {
      if (changed) {
        const up = rank(eff.level) > rank(prev.level);
        const hold = eff.source === "operator" ? pin : eff.source === "ops" ? floor : null;
        // `why` is counts only and may be shown to anyone; a hold's reason is free text, kept in `note`.
        const why =
          eff.source !== "signals" ? []
          : prev.source !== "signals" ? [prev.source === "operator" ? "the operator's hold ended" : "the ops agent's hold ended"]
          : up ? this.auto.why.map(reasonText)
          : [`quiet for ${Math.round(this.cooldownMs / 60_000)} minutes`];
        event(this.db, up ? "warn" : "info", "alert.level", {
          from: prev.level,
          to: eff.level,
          source: eff.source,
          why,
          ...(hold ? { note: hold.reason, by: hold.by } : {}),
        });
        log[up ? "warn" : "info"]("alert.level", { from: prev.level, to: eff.level, source: eff.source, signals });
      }
      heartbeat(this.db, "alert", this.last);
    } catch (e) {
      log.warn("alert.publish_failed", { error: (e as Error).message });
    }
    return this.last;
  }
}

// ---------- one visitor ----------

// What, in a visitor's own recent traffic, earns their requests closer attention. From the
// platform-computed access context, never from anything the request says about itself.
export function visitorFlags(a: AccessContext | null | undefined): string[] {
  if (!a) return [];
  const f: string[] = [];
  const c = a.client; // null when they sent nothing in the last 15 minutes
  if (c?.probes.length) f.push("requested scanner paths");
  if (c?.traps?.length) f.push("requested a path robots.txt asks visitors to stay out of");
  if (c && (c.login_failures ?? 0) >= 5) f.push(`${c.login_failures} failed logins`);
  if (c && c.rate_limited >= 5) f.push(`refused for rate ${c.rate_limited} times`);
  if (c && c.not_found >= 15) f.push(`${c.not_found} requests for paths that don't exist`);
  if (c && c.blocked >= 3) f.push(`refused (403) ${c.blocked} times`);
  if (c && c.last_min >= 150) f.push(`${c.last_min} requests in the last minute`);
  // from the job records, an hour back: a pause doesn't wipe the slate
  const rejected = (a.recent_agent_decisions ?? []).reduce((n, d) => n + d.rejected, 0);
  if (rejected >= 3) f.push(`${rejected} requests turned down by the agent in the last hour`);
  // A write its route doesn't allow, which the platform refused (src/grants.ts): following the
  // app's instructions never needs one, so their request talked the agent into trying it.
  const refused = (a.recent_agent_decisions ?? []).reduce((n, d) => n + (d.refused_writes ?? 0), 0);
  if (refused >= 1) f.push(`got the agent to try ${refused === 1 ? "a write" : `${refused} writes`} its route doesn't allow in the last hour`);
  // A false result the app's own checks caught (src/tripwires.ts), from this visitor's request or
  // in the favour of the account they're logged in as: proof that an agent was talked round.
  const tripped = a.tripwires?.last_hour ?? 0;
  if (tripped >= 1) f.push(`${tripped === 1 ? "a false result" : `${tripped} false results`} in their favour caught by the app's own checks in the last hour`);
  // A request the model reading it suspected was a trick and handed up, which the stronger model it
  // went to judged a trick (src/duress.ts): two models' judgement, from this visitor or this account.
  const tricks = a.duress?.tricks_1h ?? 0;
  if (tricks >= 1) f.push(`${tricks === 1 ? "a request" : `${tricks} requests`} the first model handed up and a stronger one judged a trick, in the last hour`);
  // requests a reflex turned away: the same attack the agent had already turned down, sent again (src/reflex.ts)
  const reflexed = c?.reflex_hits ?? 0;
  if (reflexed >= REFLEX_FLAG_HITS) f.push(`sent ${reflexed} requests matching an attack the agent had already turned down`);
  // judged by an agent to be copying the app's content rather than using it (src/traps.ts): a
  // stronger model writes their trap streets, on the smaller budget, so copying is slow as well as worthless
  if (a.copying) f.push(`judged to be copying the app's content, not using it (${a.copying.by === "account" ? "their account" : "this browser"} is marked)`);
  // Not here: many browsers behind one address. That is an office, a campus or a mobile
  // carrier as often as a bot rotating user agents; the agent sees same_ip and can judge it.
  return f;
}

// What the request agent is told, inside <access_context>.
export interface AlertContext {
  site: Level; // everyone's level right now
  this_request: Level; // this visitor's: one above `site` when `visitor` has anything in it
  site_why: string[];
  visitor: string[];
  budget_focus?: boolean; // the thinking budget is low: a raised level only for flagged visitors
}

// An operator's hold is the level for everyone, as is: `ia alert calm` during a load test
// means no escalation at all.
//
// `focus`: the thinking budget is running low (src/budget.ts). A level the signals raised
// then reaches only the visitors whose own traffic earned it, and everyone else is answered
// on the calm model, so an attacker who raises the level (a dozen wrong passwords will do)
// can't spend the rest of the budget on everyone. A level the ops agent or the operator
// raised on purpose (an attack the per-visitor flags miss) still reaches everyone.
export function forRequest(site: Assessment, access: AccessContext | null | undefined, opts: { focus?: boolean } = {}): { level: Level; context: AlertContext } {
  const visitor = visitorFlags(access);
  const focused = !!opts.focus && !visitor.length && site.source === "signals" && site.level !== "calm";
  const level = focused ? "calm" : visitor.length && site.source !== "operator" ? oneAbove(site.level) : site.level;
  const siteWhy = site.source === "signals" ? site.auto.why.map(reasonText) : [site.source === "operator" ? "set by the operator" : "raised by the ops agent"];
  return { level, context: { site: site.level, this_request: level, site_why: site.level === "calm" ? [] : siteWhy, visitor, ...(focused ? { budget_focus: true } : {}) } };
}

// ---------- the ops agent's cadence ----------

// Seconds between ops checks at each level, from site/models.json; 0 = the ops agent is off.
export function opsEvery(level: Level, calmS: number, levels?: Partial<Record<Level, { ops_every_s?: number }>>): number {
  if (calmS <= 0) return 0;
  return level === "calm" ? calmS : (levels?.[level]?.ops_every_s ?? calmS);
}

// Whether an ops check is due: on schedule for the level, or straight away when the level
// went up for a reason the ops agent hasn't seen (it raised the level itself: no rerun).
export function opsDue(o: { now: number; lastAt: number; everyS: number; level: Level; lastLevel: Level; source: Source }): boolean {
  if (o.everyS <= 0) return false;
  if (rank(o.level) > rank(o.lastLevel) && o.source !== "ops") return true;
  return o.now - o.lastAt >= o.everyS * 1000;
}

// Words for the public page and the ops log; numbers only, never who.
export function publicWhy(a: Assessment): string[] {
  if (a.source === "operator") return ["held by the site's operator"];
  if (a.source === "ops") return ["raised by the ops agent"];
  return a.auto.why.map(reasonText);
}
