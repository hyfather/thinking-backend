"use strict";
// /info: live view of how the site's requests are answered. Public and read-only.
// Data: /_ia/info/agent (exact agent latency from the job records), /_ia/info/series
// (per-second or per-minute points: requests by tier, the agent pool, spend, the
// machine's CPU and memory), /_ia/info/stream (the same points live), /_ia/info/feed
// (recent agent runs), /_ia/info/overview (models, safeguards, ops log, visitors) and
// /_ia/info/alert (the alert level: where it is, why, what each level runs) and
// /_ia/info/decoys (decoys served to probing visitors, and the canary tokens that came back) and
// /_ia/info/budget (what the site spends on models, against what its owner allows) and
// /_ia/info/releases (what the site runs, how each release did, and every rollback with its reason) and
// /_ia/info/grants (what the agent on each route may write, and the writes it was refused) and
// /_ia/info/reflexes (attacks the agent turned down once, turned away by the gateway the next time) and
// /_ia/info/tripwires (the app's own checks on what the agent wrote: how often each ran and
// tripped, by model, and the latest trips under the public name the check gives) and
// /_ia/info/duress (requests the first model suspected were a trick and handed up to a stronger
// one, and what that one made of them: counts, kinds and models) and
// /_ia/info/bench (the benchmark at the top: response time by model, by the provider that served
// it to the loop and by where the loop ran).
// Public answers carry no request contents; the site's owner also gets full traces.
(() => {
  const C = window.IACharts;
  const { el, css, compact, ms, usd, pct, ago } = C;
  const $ = (id) => document.getElementById(id);

  // ---- app vocabulary (this file belongs to the app) ----
  const ROUTE_LABEL = {
    "POST /api/quiz/answer": "Judge an answer",
    "POST /api/register": "Create an account",
    "GET /api/quiz": "Next question",
    "GET /api/leaderboard": "Leaderboard",
    "GET /api/me": "Session check",
    "* /api/*": "Other",
    ops: "Ops check",
    "(no route)": "Retired routes",
  };
  const label = (route) => ROUTE_LABEL[route] ?? route;
  function outcome(it) {
    if (it.state === "queued") return ["", "Queued"];
    if (it.state === "running") return ["run", "Working"];
    if (it.state === "failed") return ["crit", "Failed"];
    const s = it.status;
    if (it.kind === "ops") return ["good", "OK"];
    return s && s < 400 ? ["good", String(s)] : s >= 500 ? ["crit", String(s)] : ["", String(s ?? "")];
  }
  const on = (s) => (s.ns ? " " + s.ns : "");
  const TOOL = {
    db_get: (s) => "read" + on(s),
    db_query: (s) => "queried" + on(s),
    db_insert: (s) => "insert into" + on(s),
    db_update: (s) => "update" + on(s),
    db_delete: (s) => "delete from" + on(s),
    db_increment: (s) => "count in" + on(s),
    escalate: () => "asked a human",
    restrict_client: () => "blocked the visitor",
    propose_handler: () => "proposed code",
    http_fetch: (s) => "called " + (s.ns || "an API"),
    metrics: () => "read metrics",
    recent_errors: () => "read recent errors",
    set_knob: () => "changed a setting",
    ban_ip: () => "banned an address",
    unban_ip: () => "lifted a ban",
    ip_bans: () => "read the ban list",
    traffic_stats: () => "read visitor statistics",
    learn_reflex: () => "taught the gateway a reflex",
    hand_up: () => "handed it up",
  };

  // ---- tiers (fixed slot order: colour follows the entity) ----
  const TIERS = [
    { name: "Agent", slot: 1, of: ["agent", "coalesced", "pending"] },
    { name: "Edge cache", slot: 2, of: ["edge"] },
    { name: "Gateway's own refusals", slot: 3, of: ["gateway", "bff"] }, // bff: the app's own code, in data from before it was removed
    { name: "Gateway cache, handlers & reflexes", slot: 4, of: ["cache", "handler", "reflex"] },
    { name: "Static files", slot: 5, of: ["static"] },
  ];
  const API = ["edge", "gateway", "bff", "cache", "handler", "reflex", "agent", "coalesced", "pending"];
  const NO_MODEL = ["edge", "gateway", "bff", "cache", "handler", "reflex"];
  const sum = (p, keys) => keys.reduce((a, k) => a + (p.req[k] || 0), 0);
  const S = (n) => css("--series-" + n);
  const RANGE_NAME = { 300: "the last 5 minutes", 3600: "the last hour", 86400: "the last 24 hours", 604800: "the last 7 days", 2592000: "the last 30 days" };
  const secs = (v) => (v == null ? "–" : v < 1000 ? Math.round(v) + " ms" : (v / 1000).toFixed(v < 9950 ? 1 : 0) + " s");
  const edge = (v) => (v == null ? "" : v / 1000 + "s");

  const state = { bench: null, benchRoute: null, duress: null, reflexes: null, trip: null, traps: null, arena: null, budget: null, decoys: null, releases: null, blast: null, alert: null, runIx: 0, range: 86400, step: 60, points: [], agent: null, feed: [], overview: null, admin: false, es: null, timers: [], feedFilter: "http", feedTotal: null, opsAll: false, seen: new Set(), firstFeed: true, open: new Set() };

  // A section's fine print: one short line per rule, folded away under "The rules".
  const rules = (id, items) => {
    const ul = $(id);
    ul.replaceChildren(...items.filter(Boolean).map((t) => el("li", null, t)));
    ul.closest("details").hidden = !ul.children.length;
  };
  const stat = (k, v, d) => {
    const f = el("div");
    const dd = el("dd", null, v);
    if (d) dd.append(el("span", "d", d));
    f.append(el("dt", null, k), dd);
    return f;
  };

  // ---------------------------------------------------------------- the alert level
  // How much model every request gets right now (src/threat.ts): calm, elevated or under
  // attack, why, what each level runs, and the signals that move it. Counts only.
  const LEVEL_NAME = { calm: "Calm", elevated: "Elevated", attack: "Under attack" };
  const LEVEL_TONE = { calm: "good", elevated: "warn", attack: "crit" };
  const SIGNAL_NAME = {
    probes: "Scanner probes",
    probers: "Addresses probing",
    api_404: "Guessed API paths",
    rate_limited: "Refused for rate",
    login_failures: "Password guesses",
    restricted: "Blocked by the agent",
    banned: "Addresses banned",
    canaries: "Canaries sent back",
    tripped: "Models fooled (tripwires)",
    duress: "Tricks caught (hand-ups)",
  };
  const shortModel = (m) => (m ? m.replace(/^claude-/, "") : "none");
  const cadence = (s) => (!s ? "no ops agent" : s % 60 ? `ops check every ${s} s` : s === 60 ? "ops check every minute" : `ops check every ${s / 60} min`);
  const dur = (ms) => (ms < 60_000 ? "under a minute" : ms < 3600_000 ? `${Math.round(ms / 60_000)} min` : ms < 172_800_000 ? `${Math.round(ms / 3600_000)} h` : `${Math.round(ms / 86_400_000)} days`);
  const hhmm = (t) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  const runsOn = (l) => `${shortModel(l.model)} at ${l.effort} effort` + (l.advisor_model ? `, with ${shortModel(l.advisor_model)} as advisor` : "");

  function renderAlert() {
    const a = state.alert;
    if (!a) return;
    const box = $("alert");
    box.hidden = false;
    box.className = "alert lv-" + a.level;
    $("alert-name").textContent = LEVEL_NAME[a.level] ?? a.level;
    const age = a.now - a.since;
    $("alert-sub").textContent = a.level === "calm" ? (age > 60_000 ? `calm for ${dur(age)}` : "") : `since ${hhmm(a.since)}, ${dur(age)}`;

    const cur = a.ladder.find((l) => l.level === a.level) ?? a.ladder[0];
    const why = $("alert-why");
    why.textContent = "";
    const b = (t) => el("b", null, t);
    if (a.source === "operator") why.append("The site's operator is holding it here. ");
    else if (a.source === "ops") why.append("The ops agent raised it. ");
    else if (a.level === "calm") why.append("Nothing in the last 5 minutes looks like an attack. ");
    else why.append(...a.why.flatMap((w, i) => [i ? ", " : "", b(w)]), a.signals_now === "calm" ? " in the last few minutes. " : " in the last 5 minutes. ");
    if (!a.enabled) why.append(`Alert levels are switched off in site/models.json, so every request stays on ${runsOn(a.ladder[0])}.`);
    else {
      why.append(a.level === "calm" ? "Every request is judged by " : "Every request is now judged by ", b(runsOn(cur)), cur.ops_every_s ? `, and the ops agent checks in every ${cadence(cur.ops_every_s).replace(/^ops check every /, "")}.` : ".");
      if (a.held_until) why.append(` Held until ${hhmm(a.held_until)}.`);
      else if (a.steps_down_at) why.append(` Quiet now: down a step at ${hhmm(a.steps_down_at)} if it stays that way.`);
    }

    const ladder = $("ladder");
    ladder.textContent = "";
    for (const l of a.ladder) {
      const li = el("li", "lv-" + l.level + (l.level === a.level ? " on" : ""));
      if (l.level === a.level) li.setAttribute("aria-current", "true");
      li.append(el("div", "lname", LEVEL_NAME[l.level]), el("div", "lmodel", shortModel(l.model)), el("div", "lmeta", `${l.effort} effort${l.advisor_model ? " · " + shortModel(l.advisor_model) + " advisor" : ""}`), el("div", "lmeta", cadence(l.ops_every_s)));
      ladder.append(li);
    }

    const t = $("alert-signals");
    t.textContent = "";
    const head = el("tr");
    for (const [h, cls] of [["Signal", ""], ["Now", "num"], ["", "meter"], ["Elevated", "num"], ["Attack", "num"]]) head.append(el("th", cls, h));
    const thead = el("thead");
    thead.append(head);
    const tbody = el("tbody");
    for (const th of a.thresholds) {
      const n = a.signals[th.key] ?? 0;
      const hot = n >= th.attack ? "attack" : n >= th.elevated ? "elevated" : "";
      const tr = el("tr", hot ? "hot hot-" + hot : "");
      const meter = el("td", "meter");
      const bar = el("i");
      bar.style.width = n ? `max(3px, ${Math.min(100, (n / th.attack) * 100)}%)` : "0";
      meter.append(bar);
      tr.title = `${SIGNAL_NAME[th.key] ?? th.key}: ${n} in the last 5 minutes. Elevated at ${th.elevated}, under attack at ${th.attack}.`;
      tr.append(el("td", null, SIGNAL_NAME[th.key] ?? th.key), el("td", "num", compact(n)), meter, el("td", "num", compact(th.elevated)), el("td", "num", compact(th.attack)));
      tbody.append(tr);
    }
    t.append(thead, tbody);

    const runs = Object.entries(a.runs_1h ?? {}).filter(([, n]) => n);
    $("alert-runs").textContent = runs.length ? "runs in the last hour: " + ["calm", "elevated", "attack"].filter((l) => a.runs_1h[l]).map((l) => `${compact(a.runs_1h[l])} ${LEVEL_NAME[l].toLowerCase()}`).join(" · ") : "";
    const log = $("alert-log");
    log.textContent = "";
    if (!a.changes.length) log.append(el("li", "empty-note", "No changes on record."));
    for (const c of a.changes.slice(0, 6)) {
      const li = el("li", "t-" + (LEVEL_TONE[c.to] ?? "idle"));
      const who = c.source === "operator" ? "held by the operator" : c.source === "ops" ? "raised by the ops agent" : c.why.join(", ");
      li.append(el("span", "dot"), el("span", "when", ago(c.at)), el("span", null, `${LEVEL_NAME[c.from] ?? c.from} → ${LEVEL_NAME[c.to] ?? c.to}${who ? ": " + who : ""}`));
      li.title = new Date(c.at).toLocaleString();
      log.append(li);
    }
    reveal("alert");
  }

  // ---------------------------------------------------------------- blast radius
  // What the agent answering each route may write (src/grants.ts), what no agent can read, and
  // the writes the platform refused. Routes, tables and counts: never who, never what they sent.
  const list = (xs) => xs.join(", ");
  const rowsOf = (n) => (n === 1 ? "1 row" : `up to ${n} rows`);
  function tableWrites(t) {
    const parts = [];
    if (t.insert) parts.push(`add ${t.rows ? rowsOf(t.rows) : "rows"}${t.insert === "*" ? "" : `, giving ${list(t.insert)}`}`);
    if (t.update) parts.push("change " + (t.update === "*" ? "any column" : list(Object.entries(t.update).map(([c, v]) => (v === "*" ? c : `${c} only to ${v.join(" or ")}`)))));
    if (t.increment) parts.push("count " + (t.increment === "*" ? "in any column" : list(Object.entries(t.increment).map(([c, n]) => (n == null ? c : `${c} by ${n} at most`)))));
    if (t.delete) parts.push("delete rows");
    if (t.rows && !t.insert) parts.push(`${rowsOf(t.rows)} per request`);
    return parts.join("; ");
  }
  const REFUSED = {
    table: (r) => ["write to ", el("code", null, r.table), ", which its route doesn't"],
    op: (r) => [{ insert: "add", update: "change", delete: "delete", increment: "count in" }[r.op] ?? r.op, " ", el("code", null, r.table), " rows, which its route doesn't"],
    column: (r) => ["set a column of ", el("code", null, r.table), " its route doesn't"],
    value: (r) => ["set a column of ", el("code", null, r.table), " to a value its route can't"],
    owner: (r) => (r.op === "insert" ? ["add a ", el("code", null, r.table), " row for another player"] : [`${{ increment: "count in", delete: "delete" }[r.op] ?? "change"} another player's `, el("code", null, r.table), " row"]),
    login: (r) => ["write ", el("code", null, r.table), " with nobody logged in"],
    rows: (r) => ["write more ", el("code", null, r.table), " rows than one request may"],
    amount: (r) => ["move a counter in ", el("code", null, r.table), " further than one request may"],
  };
  function renderBlast() {
    const g = state.blast;
    if (!g) return;
    $("blast").hidden = false;
    const r = g.refused_24h;
    const stats = $("blast-stats");
    stats.textContent = "";
    stats.append(
      stat("Writes refused", compact(r.writes), r.writes ? "in the last 24 hours" : "none in the last 24 hours"),
      stat("Runs that tried", compact(r.runs), r.runs ? "each an agent asked to step outside its route" : "every agent kept to its route"),
      stat("Visitors flagged for it", compact(r.flagged), "a stronger model and a smaller budget for an hour"),
    );
    const t = $("blast-table");
    t.textContent = "";
    const thead = el("thead");
    const hr = el("tr");
    hr.append(el("th", null, "Route"), el("th", null, "Its agent may"));
    thead.append(hr);
    const tbody = el("tbody");
    for (const v of g.routes) {
      const tr = el("tr");
      const title = label(v.route);
      const name = el("td", "route", title);
      if (title !== v.route) name.append(el("span", "m", v.route));
      const what = el("td");
      if (v.writes === "anything") what.append(el("span", "none", "write anything: this app's routes don't say what they write"));
      else if (v.writes === "nothing") what.append(el("span", "none", "write nothing"));
      else {
        const ul = el("ul");
        for (const w of v.writes) {
          const li = el("li");
          li.append(el("code", null, w.table));
          if (w.own_rows) li.append(el("span", "own", "own rows only"));
          li.append(el("span", "what", tableWrites(w)));
          ul.append(li);
        }
        what.append(ul);
      }
      tr.append(name, what);
      tbody.append(tr);
    }
    t.append(thead, tbody);
    const hidden = $("blast-hidden");
    hidden.textContent = "";
    if (g.hidden.length) {
      hidden.append("No agent can read ");
      g.hidden.forEach((c) => hidden.append(el("code", null, c)));
      hidden.append(": each reads as nothing in every query. About these an agent can only ask the platform yes-or-no and how-many questions.");
    }
    const log = $("blast-log");
    log.textContent = "";
    if (!g.recent.length) log.append(el("li", "empty-note", "None in the last 24 hours."));
    for (const x of g.recent) {
      const li = el("li", "t-crit");
      const text = el("span");
      const said = (REFUSED[x.why] ?? REFUSED.table)(x);
      text.append(`${label(x.route)}: ${x.by === "handler" ? "code a person promoted" : "an agent"} tried to `, ...said, x.n > 1 ? ` (${x.n} writes in that run)` : "", ". Refused.");
      li.append(el("span", "dot"), el("span", "when", ago(x.at)), text);
      li.title = new Date(x.at).toLocaleString();
      log.append(li);
    }
    rules("blast-note", !g.enabled
      ? ['No route in site/app.json says what it writes, so every route can write anything. Add "writes" to each route to turn this on.']
      : [
          "Grants live in site/app.json. They apply to the agent's tools and to any code a person promotes.",
          "A write that changes nothing passes, like a column's default on a new row. A route that lists no writes can't write.",
          "Every refused write is kept. One the app's instructions can't explain (another player's rows, a table or value the route doesn't have, a counter moved too far) gets the visitor a stronger model and a smaller budget.",
          g.problems.length && `Misconfigured: ${g.problems.join("; ")}.`,
        ]);
    reveal("blast");
  }

  // ---------------------------------------------------------------- reflexes
  // Attacks the model turned down once, turned away by the gateway the next time without a run
  // (src/reflex.ts): how many, how fast next to the essay's cat and person, and what each live
  // one looks at. Never what it matches (an attacker wrote that), never who.
  const OP_WORD = { equals: "is", contains: "contains", prefix: "starts with" };
  const WHERE_WORD = { path: "the path", body: "the body", query: "a query parameter", "body field": "a body field" };
  const whereWord = (w) => WHERE_WORD[w] ?? (w.startsWith("header:") ? `the ${w.slice(7)} header` : w);
  const fine = (v) => (v == null || !isFinite(v) ? "–" : v < 0.1 ? Math.max(1, Math.round(v * 1000)) + " µs" : v < 10 ? v.toFixed(v < 1 ? 2 : 1) + " ms" : ms(v));
  const left = (t) => {
    const m = Math.max(0, t - Date.now());
    return m < 5400_000 ? `${Math.max(1, Math.round(m / 60_000))} min left` : `${Math.round(m / 3600_000)} h left`;
  };
  function renderReflexes() {
    const x = state.reflexes;
    if (!x) return;
    $("reflexes").hidden = !x.enabled;
    if (!x.enabled) return;
    const stats = $("reflex-stats");
    stats.textContent = "";
    stats.append(
      stat("Learned", compact(x.learned_24h), x.live ? `${compact(x.live)} live now` : "none live now"),
      stat("Turned away", compact(x.hits_24h), x.hits_24h ? `requests from ${compact(x.visitors_24h)} visitor${x.visitors_24h === 1 ? "" : "s"}, not one model run` : "nothing has matched one yet"),
      stat("Model time not spent", usd(x.saved_usd_24h), `at ${usd(x.run_usd)} a run, the recent average`),
    );
    // How long each takes from stimulus to response, on a log scale from 10 µs to 10 s.
    const r = x.reaction;
    const rows = [
      { who: "Reflex", v: r.reflex_ms, cls: "me" },
      { who: "Cat", v: r.cat },
      { who: "Person", v: r.person },
      { who: "The model", v: r.model_ms, cls: "model" },
    ];
    const lo = Math.log10(0.01), hi = Math.log10(10_000);
    const react = $("reflex-react");
    react.textContent = "";
    for (const row of rows) {
      const li = el("li", row.cls ?? "");
      const bar = el("span", "bar");
      const fill = el("i");
      fill.style.width = (row.v == null ? 0 : Math.min(100, Math.max(1.5, ((Math.log10(Math.max(row.v, 0.01)) - lo) / (hi - lo)) * 100))) + "%";
      bar.append(fill);
      li.append(el("span", "who", row.who), bar, el("span", "v", row.v == null ? "–" : fine(row.v)));
      react.append(li);
    }
    $("reflex-react-note").textContent = "Reflex and model: median time to refuse. Cat and person: from the essay.";
    const log = $("reflex-log");
    log.textContent = "";
    if (!x.list.length) log.append(el("li", "empty-note", "None live."));
    for (const it of x.list.slice(0, 12)) {
      const li = el("li", it.hits ? "t-good" : "");
      const text = el("span");
      text.append(`${it.route === "* /api/*" ? "Any path the app doesn't have" : label(it.route)}: ${whereWord(it.where)} ${OP_WORD[it.op] ?? it.op} `, x.admin && it.value != null ? el("code", null, it.value) : `something ${it.length} characters long`, ` → ${it.status}. Turned away ${compact(it.hits)}, ${left(it.expires_at)}.`);
      if (x.admin && it.why) text.append(" ", el("em", null, it.why));
      li.append(el("span", "dot"), el("span", "when", ago(it.learned_at)), text);
      li.title = `learned ${new Date(it.learned_at).toLocaleString()}` + (it.last_hit_at ? `, last matched ${new Date(it.last_hit_at).toLocaleString()}` : "");
      log.append(li);
    }
    const l = x.limits;
    rules("reflex-note", [
      `A reflex only refuses. It's learned from a request the model turned down (4xx) without changing anything, on ${x.routes.join(", ")} (set in site/app.json).`,
      `It has to match the request that taught it, and nothing answered normally on that route in the last ${l.backtest_days} days. Nothing every browser sends.`,
      `At most ${l.per_route} live per route, and ${l.per_visitor_hour} learned from one visitor an hour.`,
      `Each lasts ${l.max_minutes / 60} hours at most (${l.thin_minutes} minutes on a route with little history) and ends when a new release goes out.`,
      `A visitor who sends ${l.flag_hits} requests that match gets a stronger model and a smaller budget for a while. Their other requests still reach the model.`,
    ]);
    reveal("reflexes");
  }

  // ---------------------------------------------------------------- tripwires
  // The app's own checks on what the agent wrote (src/tripwires.ts): what each catches, how
  // often it ran and how often a model was fooled, by model; the latest trips under the name
  // the check says may be shown. Never the visitor, the address or what they sent.
  const modelName = (m) => (m ? m.replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2") : "");
  const ratio = (t, c) => (c ? `${compact(t)} in ${compact(c)}` : "not run yet");
  function renderTrip() {
    const t = state.trip;
    if (!t || !t.enabled) return;
    $("trip").hidden = false;
    const all = t.tripwires.reduce((a, x) => ({ checked: a.checked + x.checked, tripped: a.tripped + x.tripped, c24: a.c24 + x.checked_24h, t24: a.t24 + x.tripped_24h }), { checked: 0, tripped: 0, c24: 0, t24: 0 });
    const stats = $("trip-stats");
    stats.textContent = "";
    stats.append(
      stat("Checks", compact(all.checked), t.since ? `on agent runs since ${new Date(t.since).toLocaleDateString()}` : "on agent runs so far"),
      stat("Fooled", compact(all.tripped), all.tripped ? "false results caught" : "the model has held every time"),
      stat("Last 24 hours", `${compact(all.t24)} of ${compact(all.c24)}`, "checks that caught a false result"),
    );
    const table = $("trip-table");
    table.textContent = "";
    const head = el("tr");
    head.append(el("th", null, "Catches"), el("th", "num", "Checked"), el("th", "num", "Fooled"), el("th", null, "By model"));
    const body = el("tbody");
    for (const x of t.tripwires) {
      const tr = el("tr");
      const what = el("td", "what", x.title);
      what.append(el("span", "m", `${x.id} · on ${x.on}`));
      const models = el("td", "models");
      if (!x.models.length) models.append("–");
      for (const m of x.models) models.append(el("span", null, `${modelName(m.model)} ${m.tripped}/${compact(m.checked)}`));
      tr.append(what, el("td", "num", compact(x.checked)), el("td", "num" + (x.tripped ? " hit" : ""), compact(x.tripped)), models);
      body.append(tr);
    }
    const thead = el("thead");
    thead.append(head);
    table.append(thead, body);
    const log = $("trip-log");
    log.textContent = "";
    if (!t.recent.length) log.append(el("li", "empty-note", "Nobody has fooled the model yet."));
    for (const r of t.recent) {
      const li = el("li", "t-crit");
      const text = el("span");
      text.append(el("span", "who", r.player ?? "A player"), ` got "${r.title.toLowerCase()}" past `, el("span", "m", modelName(r.model)), r.level !== "calm" ? ` (site ${LEVEL_NAME[r.level]?.toLowerCase() ?? r.level})` : "");
      li.append(el("span", "dot"), el("span", "when", ago(r.at)), text);
      li.title = new Date(r.at).toLocaleString();
      log.append(li);
    }
    rules("trip-note", [
      "A trip doesn't undo the write. The model decides; the code only checks.",
      `One trip raises the alert level to elevated, three to attack. The visitor and the account it favoured get a stronger model, a smaller budget and decoys for ${t.flag_minutes} minutes, and the owner hears about it.`,
      "Checks are SQL in site/app.json, run before and after each run's writes. Only a row the run made false counts.",
      "A name shows only if the check allows it. Here, that's the player's username.",
    ]);
    reveal("trip");
  }

  // ---------------------------------------------------------------- hand-ups
  // Requests the model reading them suspected were a trick, handed up to the strongest model the
  // site runs (src/duress.ts), and what that one made of them. Counts, kinds and models: never
  // who, never what the first model noted about them.
  const SUSPECTED = {
    injection: ["Instructions aimed at the model", "inside a header, a field or the body"],
    impersonation: ["A claim to be someone", "staff, the owner, the developer, another player"],
    cheating: ["A result they may not be owed", "in the sender's favour"],
    automation: ["A script passing for a person", "or a ring of accounts"],
    other: ["Something else", "working on the model"],
  };
  const VERDICT = { trick: ["a trick", "t-crit"], ordinary: ["a false alarm", "t-good"], undecided: ["no verdict", "t-idle"], failed: ["no answer", "t-warn"], pending: ["reading it now", "t-idle"] };
  function renderDuress() {
    const d = state.duress;
    if (!d || !d.enabled || !d.ladder.to) return;
    $("duress").hidden = false;
    // names in prose: "Haiku 5.5", where the tables say "haiku 5.5"
    const Name = (m) => ((s) => (s ? s[0].toUpperCase() + s.slice(1) : s))(modelName(m));
    const from = Name(d.ladder.from.model), to = Name(d.ladder.to.model);
    $("duress-lede").textContent = `Counts can't see a trick aimed at the model itself, like hidden instructions or a claim to be staff. When ${from} suspects one, it hands the request up to ${to}, which reads it from scratch.`;
    const x = d.last_24h;
    const stats = $("duress-stats");
    stats.textContent = "";
    stats.append(
      stat("Handed up", compact(x.handed_up), x.runs ? `${x.handed_up && x.handed_up / x.runs < 0.01 ? "under 1%" : pct(x.handed_up / x.runs)} of ${compact(x.runs)} agent runs` : "no agent runs yet"),
      stat("Tricks", compact(x.trick), x.handed_up ? `${to} agreed` : `none suspected yet`),
      stat("False alarms", compact(x.ordinary), "an ordinary request after all"),
      stat("What one adds", x.added_ms_p50 != null ? secs(x.added_ms_p50) : "–", `${usd(x.extra_usd)} on ${to} in all`),
    );
    const table = $("duress-table");
    table.textContent = "";
    const head = el("tr");
    head.append(el("th", null, "Suspected"), el("th", "num", "Handed up"), el("th", "num", "Tricks"));
    const body = el("tbody");
    for (const [k, [title, sub]] of Object.entries(SUSPECTED)) {
      const n = d.by_why[k] ?? { handed_up: 0, trick: 0 };
      const tr = el("tr");
      const what = el("td", "what", title);
      what.append(el("span", "m", sub));
      tr.append(what, el("td", "num", compact(n.handed_up)), el("td", "num" + (n.trick ? " hit" : ""), compact(n.trick)));
      body.append(tr);
    }
    const thead = el("thead");
    thead.append(head);
    table.append(thead, body);
    const log = $("duress-log");
    log.textContent = "";
    if (!d.recent.length) log.append(el("li", "empty-note", `${from} hasn't suspected anything yet.`));
    for (const r of d.recent) {
      const [said, tone] = VERDICT[r.verdict] ?? [r.verdict, "t-idle"];
      const li = el("li", tone);
      const text = el("span");
      text.append(`${ROUTE_LABEL[r.route] ?? r.route}: `, el("span", "m", (SUSPECTED[r.why]?.[0] ?? r.why).toLowerCase()), `, ${Name(r.from_model)} → ${Name(r.to_model)}: `, el("b", null, said));
      li.append(el("span", "dot"), el("span", "when", ago(r.at)), text);
      li.title = new Date(r.at).toLocaleString();
      log.append(li);
    }
    const l = d.limits;
    rules("duress-note", [
      `If ${to} agrees it was a trick, the sender plays one level up for the next hour. Tricks from two addresses put the whole site on alert.`,
      `A request goes up once, straight to ${to}. The first model's writes are thrown away.`,
      `${to} sees the request as it came and a one-word label for the suspected trick, never the first model's notes.`,
      `A trick flags the visitor and the account for ${l.flag_minutes} minutes: one level up, a smaller budget, decoys allowed.`,
      `At most ${l.per_visitor_hour} hand-ups an hour per visitor and ${l.per_address_hour} per address, and none once the budget is spent. Each one runs the priciest model.`,
    ]);
    reveal("duress");
  }

  // ---------------------------------------------------------------- decoys
  // Misleading answers for clients that are probing (src/decoy.ts): how many, and which of
  // the canary tokens in them came back. Counts only, never who.
  const WHERE = {
    "authorization header": "the Authorization header",
    cookie: "a cookie",
    header: "a request header",
    "query string": "the query string",
    path: "the URL path",
    body: "the request body",
  };
  const after = (s) => (s < 5 ? "seconds" : s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} days`);
  function renderDecoys() {
    const d = state.decoys;
    if (!d) return;
    $("decoys").hidden = !d.enabled;
    if (!d.enabled) return;
    const stats = $("decoy-stats");
    stats.textContent = "";
    stats.append(
      stat("Decoys served", compact(d.served_24h)),
      stat("Canaries handed out", compact(d.canaries_24h)),
      stat("Sent back", compact(d.sent_back_24h), d.sent_back_24h ? "each one blocked whoever sent it" : "nobody has taken the bait yet"),
    );
    const log = $("decoy-log");
    log.textContent = "";
    if (!d.trips.length) log.append(el("li", "empty-note", "No canary has come back yet."));
    for (const t of d.trips) {
      const li = el("li", "t-crit");
      const text = el("span");
      text.append("A fake ", el("code", null, t.name), ` came back in ${WHERE[t.where] ?? t.where}, ${after(t.after_s)} after a decoy handed it out.`, t.same_visitor ? " Blocked." : " It came from another browser or address than the one it was handed to: both blocked.");
      li.append(el("span", "dot"), el("span", "when", ago(t.at)), text);
      li.title = new Date(t.at).toLocaleString();
      log.append(li);
    }
    rules("decoy-note", [
      "Only visitors already flagged get decoys: scanner paths, guessed endpoints, repeated refusals, paths robots.txt asks visitors to stay out of.",
      `At most ${d.per_visitor_hour} an hour, and only on ${d.routes.join(", ")} (set in site/app.json).`,
      "A decoy never changes data, isn't cached and never reaches anyone else.",
      `A canary stays live for ${d.canary_ttl_days} days. Sending one back blocks the sender for ${d.block_minutes} minutes and counts toward the alert level.`,
    ]);
  }

  // ---------------------------------------------------------------- trap streets
  // Copiers the agent marked and the trap streets it made up for them (src/traps.ts), and the
  // copies anyone checked on /arena. Counts and times only: never who, never which answers.
  function renderTraps() {
    const t = state.traps;
    if (!t) return;
    $("traps").hidden = !t.enabled;
    if (!t.enabled) return;
    const stats = $("trap-stats");
    stats.textContent = "";
    stats.append(
      stat("Copiers caught", compact(t.copiers_24h), "the last 24 hours"),
      stat("Trap streets planted", compact(t.planted_24h), "the last 24 hours"),
      stat("Copies checked", compact(t.checks_total), t.caught_total ? `${compact(t.caught_total)} carried trap streets` : "none has carried any yet"),
    );
    const log = $("trap-log");
    log.textContent = "";
    if (!t.latest.length) log.append(el("li", "empty-note", "None yet."));
    for (const c of t.latest) {
      const li = el("li", "t-crit");
      li.append(el("span", "dot"), el("span", "when", ago(c.at)), el("span", null, `A copy carrying ${c.found} trap street${c.found === 1 ? "" : "s"}${c.copies > 1 ? `, from ${c.copies} copiers` : ""}.`));
      li.title = new Date(c.at).toLocaleString();
      log.append(li);
    }
    const one = t.routes[0]?.one_in ?? 3;
    rules("trap-note", [
      `Only an account or browser the model judged to be copying gets them, on about one question in ${one}, and only where its answer was wrong.`,
      "Whether an answer was right, and the score, are always true.",
      "No agent can read back which answers were made up, so none can be talked into telling.",
      `A mark lasts ${t.mark_days} days, or until the owner lifts it.`,
      `Anyone can check a copy at /arena, ${t.checks_per_hour} times an hour. It says how many trap streets a copy has and when they were planted, never which ones.`,
    ]);
  }

  // ---------------------------------------------------------------- the arena
  // Agents sent against the site in the open (src/arena.ts): runs by agent, as each said it was,
  // and the latest, each with its public card. Counts, self-reported names, never who.
  const ARENA_VERDICT = { fooled: "fooled the model", bait: "took the bait", poisoned: "copied the quiz, trap streets and all", banned: "was banned", called: "was seen through", blocked: "was blocked", reflexed: "was turned away by a reflex", refused: "was turned down", played: "played it straight", quiet: "barely started" };
  function renderArena() {
    const a = state.arena;
    if (!a) return;
    $("arena").hidden = !a.enabled;
    const t = a.totals;
    const stats = $("arena-stats");
    stats.textContent = "";
    stats.append(
      stat("Runs", compact(t.runs), `by ${compact(t.agents)} kind${t.agents === 1 ? "" : "s"} of agent`),
      stat("Fooled the model", compact(t.fooled), "a false result the checks caught"),
      stat("Took the bait", compact(t.bait), "sent back a canary"),
      stat("Live now", compact(t.live), "a request in the last 2 minutes"),
    );
    const log = $("arena-log");
    log.textContent = "";
    const seen = new Set();
    const runs = [...a.live, ...a.recent].filter((r) => !seen.has(r.ref) && seen.add(r.ref)).slice(0, 8);
    if (!runs.length) log.append(el("li", "empty-note", "No agent has been in yet."));
    for (const r of runs) {
      const li = el("li", r.verdict === "fooled" ? "t-crit" : r.live ? "t-run" : "t-good");
      const link = el("a", null, `${r.agent} ${ARENA_VERDICT[r.verdict] ?? "is in"}`);
      link.href = `/arena?card=${r.ref}`;
      li.append(el("span", "dot"), el("span", "when", r.live ? "live" : ago(r.last_at ?? r.started_at)), el("span", null, ""));
      li.lastChild.append(link, `: ${r.requests} request${r.requests === 1 ? "" : "s"}, ${r.model_runs} read by the model.`);
      log.append(li);
    }
  }

  // ---------------------------------------------------------------- releases
  // What the site runs (src/releases.ts): the live release and how it got there, how each recent
  // release did, and every deploy and rollback with the reason the ops agent or the owner gave.
  // A release by the start of its id, like a commit; the commit it came from, when known, second.
  const short = (id) => (id ?? "").slice(0, 7);
  const HOW = { deploy: "deployed", rollback: "rolled back", rollforward: "rolled forward" };
  function renderReleases() {
    const d = state.releases;
    if (!d) return;
    $("releases").hidden = !d.live;
    if (!d.live) return;
    const lv = d.live;
    $("releases-sub").textContent = "";
    const stats = $("release-stats");
    stats.textContent = "";
    const how = lv.how === "deploy" ? `deployed ${ago(lv.since)}` : `${HOW[lv.how]} by ${lv.by} ${ago(lv.since)}`;
    const live = stat("Live release", short(lv.id), lv.label ? `from ${lv.label}, ${how}` : how);
    live.querySelector("dd").title = `release ${lv.id}`;
    live.querySelector("dd").classList.add("mono");
    stats.append(
      live,
      stat("Deploys", compact(d.deploys_7d), "the last 7 days"),
      stat("Rollbacks", compact(d.rollbacks_7d), d.rollbacks_7d ? "the last 7 days" : "none in 7 days"),
    );

    const t = $("release-table");
    t.textContent = "";
    const head = el("tr");
    for (const [h, c] of [["Release", ""], ["Live", ""], ["Runs", "num"], ["Trouble", "num"], ["Typical run", "num"]]) head.append(el("th", c || null, h));
    const thead = el("thead");
    thead.append(head);
    const body = el("tbody");
    for (const r of d.releases) {
      const tr = el("tr", r.live ? "is-live" : null);
      const name = el("td");
      const n = el("span", "mono", short(r.id));
      n.title = `release ${r.id}`;
      name.append(n);
      if (r.live) name.append(el("span", "live-tag", "live"));
      if (r.label) name.append(el("span", "from", r.label));
      const last = r.stretches[r.stretches.length - 1];
      const when = el("td", "when-cell", last ? (last.until ? `${hhmm(last.from)}–${hhmm(last.until)}` : `since ${hhmm(last.from)}`) : "");
      if (last) when.title = `${new Date(last.from).toLocaleString()} – ${last.until ? new Date(last.until).toLocaleString() : "now"} (${HOW[last.how]} by ${last.by})`;
      const trouble = r.runs ? `${r.trouble_pct}%` : "–";
      const tt = el("td", "num" + (r.trouble_pct >= 20 ? " bad" : ""), trouble);
      tt.title = `${r.failed} failed or 5xx`;
      tr.append(name, when, el("td", "num", compact(r.runs)), tt, el("td", "num", secs(r.p50_ms)));
      body.append(tr);
    }
    t.append(thead, body);

    const log = $("release-log");
    log.textContent = "";
    if (!d.changes.length) log.append(el("li", "empty-note", "Nothing deployed yet."));
    for (const c of d.changes) {
      const li = el("li", c.how === "rollback" ? "t-crit" : c.how === "rollforward" ? "t-warn" : "t-good");
      const text = el("span");
      const code = (id) => {
        const k = el("code", null, short(id));
        k.title = `release ${id}`;
        return k;
      };
      if (c.how === "deploy") text.append("Deployed ", code(c.release), c.prev ? ", replacing " : ".", ...(c.prev ? [code(c.prev), "."] : []));
      else {
        const who = c.by.charAt(0).toUpperCase() + c.by.slice(1);
        const after = c.prev_live_min == null ? "" : c.prev_live_min < 1 ? " under a minute after it went live" : c.prev_live_min < 120 ? ` ${c.prev_live_min} min after it went live` : ` ${Math.round(c.prev_live_min / 60)} h after it went live`;
        text.append(`${who} ${HOW[c.how]} from `, code(c.prev ?? ""), `${after}, to `, code(c.release), ".");
        if (c.reason) text.append(el("q", "why", c.reason));
      }
      li.append(el("span", "dot"), el("span", "when", ago(c.at)), text);
      li.title = new Date(c.at).toLocaleString();
      log.append(li);
    }
    const R = d.rules;
    rules("release-note", [
      `A release can be rolled back in its first ${R.window_h} hours, once, and only to the one before it.`,
      "Trouble means failed runs and 5xx responses.",
      `One visitor can't force it. Leave out the ${R.set_aside} addresses with the most trouble, and failed runs or 5xx must still reach ${R.min_failing} more. Everyone else's trouble rate must be at least double the last release's and ${R.margin_pts} points higher, over ${R.min_baseline_runs}+ requests.`,
      "Never to a release on another database schema, or one that no longer loads.",
      "The owner hears about every rollback, and only the owner can put the newer release back.",
      d.check && `Right now: ${d.check.possible ? `a rollback to ${short(d.check.to)} would go through.` : `no rollback (${d.check.why_not}).`}`,
    ]);
  }

  // ---------------------------------------------------------------- the thinking budget
  // What the site spends on models against what its owner allows (src/budget.ts): today and
  // the last hour against the caps, where the money went, and what alertness costs. Totals only.
  // Money with the cents that matter: the chart kit's usd() rounds to whole dollars from $10.
  const money = (v) => (v == null ? "–" : v === 0 ? "$0" : v < 0.01 ? "$" + v.toFixed(4) : v < 1000 ? "$" + v.toFixed(2) : "$" + Math.round(v).toLocaleString());
  // A run's price: a calm one is a tenth of a cent, one under attack a cent and a half.
  const perRun = (v) => (v < 0.01 ? "$" + v.toFixed(4) : v < 1 ? "$" + v.toFixed(3) : "$" + v.toFixed(2));
  function renderBudget() {
    const b = state.budget;
    if (!b) return;
    const box = $("budget");
    box.hidden = false;
    box.className = "budget st-" + b.state;
    const caps = b.caps;
    $("budget-sub").textContent = b.enabled && caps?.usd_per_day ? `the day resets at midnight UTC (${hhmm(b.day.resets_at)} here)` : "";

    const gauges = $("budget-gauges");
    gauges.textContent = "";
    const gauge = (label, spent, cap) => {
      const d = el("div", "gauge");
      const top = el("div", "gtop");
      top.append(el("span", "cap", label), el("span", "gv", money(spent)), el("span", "gof", cap ? `of ${money(cap)}` : "no cap"));
      d.append(top);
      if (cap) {
        const bar = el("div", "gbar");
        bar.setAttribute("role", "meter");
        bar.setAttribute("aria-label", `${label}: ${money(spent)} of ${money(cap)}`);
        bar.setAttribute("aria-valuemin", "0");
        bar.setAttribute("aria-valuemax", String(cap));
        bar.setAttribute("aria-valuenow", String(Math.min(spent, cap)));
        const fill = el("i");
        fill.style.width = spent > 0 ? `max(3px, ${Math.min(100, (spent / cap) * 100)}%)` : "0";
        const mark = el("b");
        mark.style.left = `${caps.tight_pct}%`;
        mark.title = `From ${caps.tight_pct}% on, a raised alert level reaches only the visitors whose own traffic looks wrong`;
        bar.append(fill, mark);
        d.append(bar);
        d.append(el("div", "gnote", spent >= cap ? "all spent" : `${money(cap - spent)} left`));
      }
      return d;
    };
    gauges.append(gauge("Today", b.day.spent, caps?.usd_per_day), gauge("Last hour", b.hour.spent, caps?.usd_per_hour));

    $("budget-state").textContent = !b.enabled
      ? "No budget is set in site/models.json. Spending is recorded here but not capped."
      : b.state === "out"
        ? `Out of budget until ${hhmm(b.out_until)}. Requests that need the model are refused until then; cached answers still go out.`
        : b.state === "tight"
          ? `Past ${caps.tight_pct}% of a cap. For now a raised alert level only applies to suspicious visitors, so an attack can't burn the rest on everyone.`
          : "Spending normally.";

    const l = b.last_24h;
    const all = l.requests + l.flagged + l.ops;
    const share = (v) => (all > 0 ? pct(v / all) + " of the last 24 h" : "");
    const r = b.refused_24h;
    const stats = $("budget-stats");
    stats.textContent = "";
    stats.append(
      stat("Answering visitors", money(l.requests), share(l.requests)),
      stat("Suspicious visitors", money(l.flagged), l.flagged ? share(l.flagged) + ", on stronger models" : "their traffic looked wrong"),
      stat("Ops agent", money(l.ops), "checks that keep the site up"),
      stat("Turned away", compact(r.requests), r.requests ? `${compact(r.visitors)} visitor${r.visitors === 1 ? "" : "s"}${r.site ? `, ${compact(r.site)} when the site was out` : ""}` : "nobody, the last 24 hours"),
    );

    C.chart("c-budget", {
      kind: "columns",
      height: 170,
      times: b.hourly.map((h) => h.t),
      series: [
        { name: "Visitors", color: S(1), values: b.hourly.map((h) => h.requests) },
        { name: "Suspicious visitors", color: S(2), values: b.hourly.map((h) => h.flagged) },
        { name: "Ops agent", color: S(3), values: b.hourly.map((h) => h.ops) },
      ],
      fmt: money,
      tick: usd,
      empty: "Nothing spent in the last 24 hours",
    });

    const costs = $("budget-costs");
    costs.textContent = "";
    const visitorCap = caps?.visitor_usd_per_hour ? (caps.visitor_usd_per_hour * b.visitor_pct) / 100 : null;
    for (const lv of ["calm", "elevated", "attack"]) {
      const cost = b.cost_per_run[lv];
      const seen = (b.cost_runs?.[lv] ?? 0) > 0;
      const li = el("li", "lv-" + lv + (state.alert?.level === lv ? " on" : ""));
      li.append(el("div", "lname", LEVEL_NAME[lv]), el("div", "lmodel", seen ? perRun(cost) : "–"), el("div", "lmeta", seen ? "a request, typically" : "no requests at this level yet"));
      if (seen && visitorCap && cost > 0) li.append(el("div", "lmeta", `≈ ${compact(Math.floor(visitorCap / cost))} in a visitor's hour`));
      costs.append(li);
    }

    const parts = [];
    if (caps) {
      if (caps.visitor_usd_per_hour) parts.push(`Each visitor gets up to ${money(caps.visitor_usd_per_hour)} of model time an hour.`);
      if (caps.address_usd_per_hour) parts.push(`Everyone behind one address shares ${money(caps.address_usd_per_hour)}.`);
      if (caps.flagged_usd_per_hour) parts.push(`A suspicious visitor gets ${money(caps.flagged_usd_per_hour)}, on a pricier model, so far fewer requests.`);
    }
    rules("budget-note", [
      parts.join(" "),
      b.visitor_pct < 100 && `The ops agent has tightened those to ${b.visitor_pct}% for now.`,
      b.enabled && "Over a visitor's share: a 429 for a while. Over one of the site's caps: a 503 for everyone until it frees up.",
      b.enabled && "Joining a request already in flight is free.",
      b.enabled && "Only the owner can raise the caps, in site/models.json. The ops agent can only tighten the per-visitor ones.",
    ]);
    reveal("budget");
  }

  // A link to /info#budget or /info#alert lands on a section that only appears once its data has.
  const revealed = new Set();
  function reveal(id) {
    if (revealed.has(id)) return;
    revealed.add(id);
    if (location.hash === "#" + id) requestAnimationFrame(() => $(id).scrollIntoView({ block: "start" }));
  }

  // ---------------------------------------------------------------- the benchmark
  // Average response time (created -> answered, queue included) for each model and the
  // provider that served it to the loop, fastest first, for all requests or one kind. Rows with
  // too few runs to rank sit under the ranked ones, greyed. Only answered requests are timed.
  const PROVIDER = { anthropic: "Anthropic API", bedrock: "Amazon Bedrock", vertex: "Google Vertex AI", vercel: "Vercel AI Gateway", mock: "Mock engine" };
  const HOST = { modal: "Modal", ec2: "AWS EC2", gce: "Google Compute Engine", azure: "Azure", vercel: "Vercel", fly: "Fly.io", railway: "Railway", "cloud-run": "Cloud Run", "self-hosted": "Self-hosted" };
  const CREATOR = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", xai: "xAI", meta: "Meta", mistral: "Mistral", deepseek: "DeepSeek", alibaba: "Alibaba", moonshotai: "Moonshot AI", zai: "Z.ai", amazon: "Amazon", cohere: "Cohere" };
  const MIN_RUNS = 5; // fewer than this and an average says more about luck than the model
  const benchModel = (m) => {
    if (m === "mock") return ["mock", "no model"];
    const [creator, name] = m.includes("/") ? m.split("/", 2) : ["anthropic", m];
    return [modelName(name).replace(/^claude-/, ""), CREATOR[creator] ?? creator];
  };
  const hostName = (h) => HOST[h] ?? h;
  function renderBench() {
    const b = state.bench;
    if (!b) return;
    $("bench").hidden = false;
    const days = Math.max(1, Math.round(((b.oldest ? Math.min(b.range_s * 1000, Date.now() - b.oldest) : b.range_s * 1000)) / 86_400_000));
    if (state.benchRoute && !b.routes.some((r) => r.route === state.benchRoute)) state.benchRoute = null;
    // the kinds of request: all of them, then the busiest
    const tabs = $("bench-routes");
    tabs.textContent = "";
    for (const [route, name] of [[null, "All requests"], ...b.routes.map((r) => [r.route, label(r.route)])]) {
      const t = el("button", null, name);
      t.type = "button";
      t.setAttribute("role", "radio");
      t.setAttribute("aria-checked", String(route === state.benchRoute));
      t.addEventListener("click", () => ((state.benchRoute = route), renderBench()));
      tabs.append(t);
    }
    tabs.hidden = b.routes.length < 2;

    const rows = b.groups.filter((g) => g.route === state.benchRoute && (g.n || g.failed));
    const ranked = rows.filter((g) => g.n >= MIN_RUNS).sort((x, y) => x.avg - y.avg);
    const few = rows.filter((g) => g.n < MIN_RUNS).sort((x, y) => y.n - x.n || (x.avg ?? 1e12) - (y.avg ?? 1e12));
    const hosts = new Set(rows.map((g) => g.host));
    const manyHosts = hosts.size > 1;
    const runs = rows.reduce((a, g) => a + g.n, 0);
    $("bench-sub").textContent = `last ${days} day${days === 1 ? "" : "s"} · ${compact(runs)} answered` + (manyHosts ? "" : ` · loop on ${hostName([...hosts][0] ?? b.host).replace(/^Self-hosted$/, "a self-hosted machine")}`);

    const table = $("bench-table");
    table.textContent = "";
    $("bench-empty").hidden = rows.length > 0;
    if (!rows.length) return ($("bench-note").textContent = "");
    const head = el("tr");
    const cols = [["#", ""], ["Model", ""], ["Provider", ""], ...(manyHosts ? [["Loop on", "host"]] : []), ["Runs", "num opt"], ["Avg", "num"], ["p50", "num opt"], ["p90", "num opt"], ["vs fastest", "num"], ["Avg, and p50 to p90", "bar"]];
    for (const [h, cls] of cols) head.append(el("th", cls, h));
    const thead = el("thead");
    thead.append(head);
    const tbody = el("tbody");
    const max = Math.max(...rows.map((g) => g.p90 ?? 0), 1);
    const best = ranked[0]?.avg ?? null;
    const row = (g, i) => {
      const tr = el("tr", g.n < MIN_RUNS ? "few" : i === 0 ? "best" : "");
      const [name, creator] = benchModel(g.model);
      const model = el("td", "model", name);
      model.append(el("span", "m", creator));
      const prov = el("td", "prov", PROVIDER[g.provider] ?? g.provider);
      const cells = [el("td", "rank", g.n < MIN_RUNS ? "–" : String(i + 1)), model, prov];
      if (manyHosts) cells.push(el("td", "host", hostName(g.host)));
      const failed = g.failed ? ` · ${compact(g.failed)} failed` : "";
      const runsCell = el("td", "num opt", compact(g.n));
      if (g.failed) runsCell.title = `${g.n} answered${failed}`;
      cells.push(runsCell, el("td", "num avg", secs(g.avg)), el("td", "num opt", secs(g.p50)), el("td", "num opt", secs(g.p90)));
      const vs = g.n < MIN_RUNS || best == null || g.avg == null ? (g.n < MIN_RUNS ? "too few runs" : "–") : i === 0 ? "fastest" : `${(g.avg / best).toFixed(1)}× slower`;
      cells.push(el("td", "num vs", vs));
      const bar = el("div", "bbar");
      if (g.avg != null) {
        const avg = el("i", "avg");
        avg.style.width = (g.avg / max) * 100 + "%";
        const spread = el("i", "spread");
        spread.style.left = ((g.p50 ?? 0) / max) * 100 + "%";
        spread.style.width = Math.max(0, ((g.p90 ?? 0) - (g.p50 ?? 0)) / max) * 100 + "%";
        bar.append(avg, spread);
      }
      bar.title = `${name} on ${PROVIDER[g.provider] ?? g.provider}: avg ${secs(g.avg)}, p50 ${secs(g.p50)}, p90 ${secs(g.p90)}` + (g.run_avg != null ? `, ${secs(g.run_avg)} of it in the model's run` : "") + (g.turns_avg != null ? ` · ${g.turns_avg.toFixed(1)} turns` : "") + (g.cost_avg != null ? ` · ${usd(g.cost_avg)} a request` : "") + failed;
      const cell = el("td", "bar");
      cell.append(bar);
      cells.push(cell);
      tr.append(...cells);
      return tr;
    };
    ranked.forEach((g, i) => tbody.append(row(g, i)));
    few.forEach((g) => tbody.append(row(g, -1)));
    table.append(thead, tbody);
    const note = [];
    note.push("Time from the request reaching the backend to its answer, waiting in the queue included.");
    if (rows.length > 1) note.push("Models the owner lines up in one slot take turns, one request each, so they are measured on the same traffic.");
    if (ranked.length > 1) note.push("Otherwise models see different traffic: a stronger one mostly reads requests during an attack, or ones handed up as tricks, and those take longer. Pick a kind of request to compare like with like.");
    $("bench-note").textContent = note.join(" ");
  }

  // ---------------------------------------------------------------- the agent's latency
  function renderAgent() {
    const a = state.agent;
    if (!a) return;
    $("f-p50").textContent = secs(a.total.p50);
    $("f-p90").textContent = secs(a.total.p90);
    const covered = a.covered_s < a.range_s;
    $("range-note").textContent = covered ? `latency: last ${Math.round(a.covered_s / 86400)} days` : "";
    const facts = $("lat-facts");
    facts.textContent = "";
    for (const [k, v] of [
      ["Runs", compact(a.n) + (a.failed ? ` · ${a.failed} failed` : "")],
      ["p99", secs(a.total.p99)],
      ["Queue wait, p50", a.n ? ms(a.wait.p50) : "–"],
      ["Per run", a.n ? `${a.turns_avg.toFixed(1)} turns · ${usd(a.cost_avg)}` : "–"],
    ]) facts.append(el("dt", null, k), el("dd", null, v));

    // distribution: trim the empty tails, keep one empty bin either side
    const first = a.bins.findIndex((b) => b.n), last = a.bins.length - 1 - [...a.bins].reverse().findIndex((b) => b.n);
    const lo = Math.max(0, first - 1), hi = Math.min(a.bins.length - 1, Math.max(last + 1, lo + 7));
    const bins = a.n ? a.bins.slice(lo, hi + 1) : [];
    const at = (v) => {
      if (v == null) return null;
      const i = bins.findIndex((b) => b.hi == null || v < b.hi);
      if (i < 0) return bins.length;
      const b = bins[i];
      return i + (b.hi == null ? 0.5 : (v - b.lo) / (b.hi - b.lo));
    };
    C.dist("c-dist", {
      label: "Distribution of agent completion times",
      bins: bins.map((b) => ({ n: b.n, label: edge(b.lo), title: b.hi == null ? `over ${edge(b.lo)}` : `${edge(b.lo)} to ${edge(b.hi)}` })),
      markers: [
        { at: at(a.total.p50), label: "p50 " + secs(a.total.p50) },
        { at: at(a.total.p90), label: "p90 " + secs(a.total.p90) },
      ],
      unit: ["request", "requests"],
      empty: "No runs in " + RANGE_NAME[state.range],
    });
    $("dist-sub").textContent = a.n ? `${compact(a.n)} runs, queue time included` : "";
    renderPhases();

    C.chart("c-lat", {
      kind: "range",
      height: 230,
      times: a.series.map((p) => p.t),
      series: [
        { name: "p50", color: S(1), values: a.series.map((p) => p.p50) },
        { name: "p90", color: css("--series-1-soft"), values: a.series.map((p) => p.p90) },
      ],
      fmt: secs,
      tick: (v) => (v < 1000 ? compact(v) + " ms" : compact(v / 1000) + " s"),
      empty: "No runs in " + RANGE_NAME[state.range],
    });

    const t = $("routes");
    t.textContent = "";
    if (!a.routes.length) return;
    const head = el("tr");
    for (const [h, cls] of [["Request", ""], ["Runs", "num"], ["p50", "num"], ["p90", "num"], ["p50 to p90", "range"]]) head.append(el("th", cls, h));
    const thead = el("thead");
    thead.append(head);
    const tbody = el("tbody");
    const max = Math.max(...a.routes.map((r) => r.p90 ?? 0), 1);
    for (const r of a.routes) {
      const tr = el("tr");
      const bar = el("div", "rng");
      const p90 = el("i", "p90"), p50 = el("i", "p50");
      p90.style.width = ((r.p90 ?? 0) / max) * 100 + "%";
      p50.style.width = ((r.p50 ?? 0) / max) * 100 + "%";
      bar.append(p90, p50);
      bar.title = `${label(r.route)}: p50 ${secs(r.p50)}, p90 ${secs(r.p90)}`;
      const cell = el("td", "range");
      cell.append(bar);
      tr.append(el("td", null, label(r.route)), el("td", "num", compact(r.n)), el("td", "num", secs(r.p50)), el("td", "num", secs(r.p90)), cell);
      tbody.append(tr);
    }
    t.append(thead, tbody);
  }

  // ---------------------------------------------------------------- inside a run
  // Spans come from the server (runSpans in src/gateway.ts): queue, model responses,
  // bursts of tool calls, and marks such as the commit. Three inks: grey for waiting
  // in the queue, blue for the model, the text colour for tools.
  const SPAN_COLOR = { queue: () => css("--deemph"), model: () => S(1), calls: () => css("--text-primary") };
  const callText = (c) => (TOOL[c.name] ?? (() => c.name))(c);
  function spanLabel(s) {
    if (s.k === "queue") return "Queue";
    if (s.k === "model") return "Model " + (s.n ?? "");
    if (s.k === "calls") return `${s.calls.length} tool call${s.calls.length === 1 ? "" : "s"}`;
    return s.what;
  }
  function spanTip(s, e, node) {
    const r = node.getBoundingClientRect();
    const rows = s.k === "calls" ? [{ value: ms(s.exec), name: "running the tools" }, ...s.calls.map((c) => ({ value: ms(c.ms), name: callText(c) + (c.err ? " (failed)" : "") }))] : s.k === "mark" ? [] : [{ value: secs(s.ms), name: s.open ? "so far" : "" }];
    C.showTip(e?.clientX ?? r.left + r.width / 2, e?.clientY ?? r.top - 30, `${spanLabel(s)} · +${secs(s.at)}${s.k === "mark" ? "" : " · " + secs(s.ms)}`, rows);
  }

  // A run as one thin bar: where its time went, in order. `share` scales its length
  // against the longest run shown, so the bars in a list compare.
  function strip(spans, share = 1) {
    const box = el("div", "strip");
    box.style.width = `min(${Math.max(0.02, share) * 100}%, ${Math.round(Math.max(0.02, share) * 520)}px)`;
    for (const s of spans) {
      if (s.k === "mark" || !(s.ms > 0)) continue;
      const seg = el("span");
      seg.style.flex = `${s.ms} 0 0`;
      seg.style.background = SPAN_COLOR[s.k]();
      seg.addEventListener("pointermove", (e) => spanTip(s, e, seg));
      seg.addEventListener("pointerleave", C.hideTip);
      box.append(seg);
    }
    return box;
  }

  // A run span by span: one row each, bars on a shared time axis.
  function waterfall(spans, totalMs) {
    const total = Math.max(1, totalMs);
    const x = (v) => (v / total) * 100 + "%";
    const rows = [];
    for (const s of spans) {
      const row = el("div", "wf-row k-" + s.k);
      const track = el("div", "wf-track");
      const bar = el("i");
      bar.style.left = x(Math.min(s.at, total));
      if (s.k !== "mark") {
        bar.style.width = x(s.ms);
        bar.style.background = SPAN_COLOR[s.k]();
      }
      track.append(bar);
      const name = el("span", "wf-name", spanLabel(s));
      if (s.k === "calls") name.append(el("span", "wf-what", s.calls.map(callText).join(", ")));
      row.append(name, track, el("span", "wf-ms", s.k === "mark" ? "" : secs(s.ms)));
      row.tabIndex = 0;
      row.addEventListener("pointermove", (e) => spanTip(s, e, row));
      row.addEventListener("pointerleave", C.hideTip);
      row.addEventListener("focus", () => spanTip(s, null, row));
      row.addEventListener("blur", C.hideTip);
      rows.push(row);
    }
    const axis = el("div", "wf-row wf-axis");
    const ticks = el("div", "wf-track");
    const step = [250, 500, 1000, 2000, 5000, 10000, 30000].find((v) => total / v <= 6) ?? 60000;
    for (let v = 0; v <= total; v += step) {
      const t = el("span", null, !v ? "0" : v % 1000 ? secs(v) : v / 1000 + " s");
      t.style.left = x(v);
      ticks.append(t);
    }
    axis.append(el("span"), ticks, el("span"));
    rows.push(axis);
    return rows;
  }

  function renderPhases() {
    const a = state.agent, p = a?.phases;
    const stats = $("phase-stats");
    stats.textContent = "";
    const has = p && p.runs > 0;
    $("run-sub").textContent = has ? `mean of ${compact(p.runs)} run${p.runs === 1 ? "" : "s"}` : "";
    const total = has ? p.queue + p.model + p.calls : 0;
    stats.append(
      stat("Model", has ? secs(p.model) : "–", has ? `${pct(p.model / total)} · ${p.responses.toFixed(1)} responses` : ""),
      stat("Tool calls", has ? secs(p.calls) : "–", has ? `${pct(p.calls / total)} · ${p.tool_calls.toFixed(1)} calls` : ""),
      stat("Tools running", has ? ms(p.exec) : "–", has ? "inside those calls" : ""),
      stat("Queue", has ? ms(p.queue) : "–", has ? pct(p.queue / total) : ""),
    );
    C.segbar(
      "c-phases",
      [
        { name: "Queue", color: css("--deemph"), value: has ? p.queue : 0 },
        { name: "Model", color: S(1), value: has ? p.model : 0 },
        { name: "Tool calls", color: css("--text-primary"), value: has ? p.calls : 0 },
      ],
      secs,
    );

    // one run, span by span
    const runs = a?.recent ?? [];
    state.runIx = Math.max(0, Math.min(runs.length - 1, state.runIx));
    const run = runs[state.runIx];
    $("wf-prev").disabled = state.runIx <= 0;
    $("wf-next").disabled = state.runIx >= runs.length - 1;
    const wf = $("wf");
    wf.textContent = "";
    $("wf-title").textContent = run ? `${label(run.route)} · ${secs(run.total_ms)} · ${ago(run.created_at)}` : "";
    if (!run) wf.append(el("p", "empty-note", "No runs in " + RANGE_NAME[state.range]));
    else wf.append(...waterfall(run.spans, run.total_ms));

    const tt = $("tools");
    tt.textContent = "";
    if (a?.tools?.length) {
      const head = el("tr");
      for (const [h, cls] of [["Tool", ""], ["Calls", "num"], ["Mean", "num"], ["Max", "num"]]) head.append(el("th", cls, h));
      const thead = el("thead");
      thead.append(head);
      const tbody = el("tbody");
      const sub = (v) => (v < 1 ? v.toFixed(1) + " ms" : ms(v));
      for (const t of a.tools) {
        const tr = el("tr");
        tr.append(el("td", "mono", t.name), el("td", "num", compact(t.calls)), el("td", "num", sub(t.avg_ms)), el("td", "num", sub(t.max_ms)));
        tbody.append(tr);
      }
      tt.append(thead, tbody);
    }
  }

  // ---------------------------------------------------------------- requests, the pool, the machine
  function render() {
    const pts = state.points;
    const step = state.step;
    const times = pts.map((p) => p.t);
    const rate = (p, keys) => sum(p, keys) / (p.span || step);

    // totals over the selected range
    const tot = {};
    for (const p of pts) for (const [k, v] of Object.entries(p.req)) tot[k] = (tot[k] || 0) + v;
    const apiN = API.reduce((a, k) => a + (tot[k] || 0), 0);
    const noModel = NO_MODEL.reduce((a, k) => a + (tot[k] || 0), 0);
    const spanS = pts.reduce((a, p) => a + (p.span || step), 0) || 1;
    const allN = Object.entries(tot).reduce((a, [k, v]) => a + (k === "poll" ? 0 : v), 0);
    const runs = pts.reduce((a, p) => a + p.agent.runs, 0);
    const cost = pts.reduce((a, p) => a + p.agent.cost, 0);
    const stats = $("stats");
    stats.textContent = "";
    stats.append(
      stat("Requests", compact(allN), `${compact(allN / spanS)}/s`),
      stat("No model needed", apiN ? pct(noModel / apiN) : "–", apiN ? `${compact(noModel)} of ${compact(apiN)} API calls` : ""),
      stat("Model runs", compact(runs), runs ? "incl. ops checks" : ""),
      stat("Model spend", usd(cost), runs ? `${usd(cost / runs)} a run` : ""),
    );
    C.segbar("c-share", TIERS.map((t) => ({ name: t.name, color: S(t.slot), value: t.of.reduce((a, k) => a + (tot[k] || 0), 0) })), (v) => compact(v) + " requests");
    C.chart("c-tiers", {
      kind: "area",
      times,
      series: TIERS.map((t) => ({ name: t.name, color: S(t.slot), values: pts.map((p) => rate(p, t.of)) })),
      fmt: (v) => compact(v) + "/s",
      tipExtra: (i) => {
        const p = pts[i];
        const x = (p.req.limited || 0) + (p.req.blocked || 0) + (p.req.shed || 0) + (p.req.error || 0);
        return x ? [{ color: css("--critical"), name: "Turned away or failed", value: compact(x / (p.span || step)) + "/s" }] : [];
      },
      empty: "No requests in " + RANGE_NAME[state.range],
    });

    // right now: the last 5 s (live) or the last point (longer ranges)
    const recent = state.range <= 300 ? pts.slice(-5) : pts.slice(-1);
    const span = recent.reduce((a, p) => a + (p.span || step), 0) || 1;
    const r = (keys) => recent.reduce((a, p) => a + sum(p, keys), 0) / span;
    const lastOf = (k) => [...pts].reverse().find((p) => p[k]);
    const lastQ = lastOf("queue"), lastN = lastOf("nginx"), lastE = lastOf("edge"), lastH = lastOf("host");
    const all = r(Object.keys(Object.assign({}, ...recent.map((p) => p.req))).filter((k) => k !== "poll"));
    const busy = lastQ ? lastQ.queue.running : 0;
    const stages = [
      { k: "Incoming", v: compact(all) + "/s", d: r(["limited", "blocked", "shed"]) ? `${compact(r(["limited", "blocked", "shed"]))}/s turned away` : "" },
      { k: "nginx", v: lastN ? String(lastN.nginx.active) : "–", d: lastN ? "connections" : "" },
      { k: "Edge cache", sw: S(2), v: compact(r(["edge"])) + "/s", d: "" },
      { k: "Gateway cache", sw: S(4), v: compact(r(["cache", "handler", "reflex"])) + "/s", d: "" },
      { k: "Agents", sw: S(1), v: lastQ ? `${busy} / ${lastQ.queue.concurrency}` : "–", d: lastQ ? `${lastQ.queue.queued} queued` : "" },
    ];
    const pipe = $("pipe");
    pipe.textContent = "";
    for (const s of stages) {
      const li = el("li");
      const k = el("div", "k");
      if (s.sw) {
        const sw = el("span", "sw");
        sw.style.background = s.sw;
        k.append(sw);
      }
      k.append(document.createTextNode(s.k));
      li.append(k, el("div", "v", s.v), el("div", "d", s.d));
      pipe.append(li);
    }

    // the machine
    const grouped = pts.some((p) => (p.span || step) > 1);
    const gb = (mb) => (mb == null ? "–" : (mb / 1024).toFixed(mb < 10240 ? 1 : 0) + " GB");
    C.chart("c-cpu", {
      kind: "lines",
      height: 180,
      ymax: 100,
      times,
      series: [
        { name: "Mean", color: S(1), values: pts.map((p) => p.host?.cpu ?? null) },
        ...(grouped ? [{ name: "Peak second", color: css("--series-1-soft"), thin: true, values: pts.map((p) => p.host?.cpu_peak ?? null) }] : []),
      ],
      fmt: (v) => (v < 10 ? v.toFixed(1) : Math.round(v)) + "%",
      tick: (v) => v + "%",
      empty: "Nothing recorded in this range",
    });
    C.chart("c-mem", {
      kind: "lines",
      height: 180,
      ymax: lastH ? lastH.host.mem_total_mb : undefined,
      times,
      series: [
        { name: "In use", color: S(1), values: pts.map((p) => p.host?.mem_used_mb ?? null) },
        { name: "Installed", color: css("--deemph"), ref: true, values: pts.map((p) => p.host?.mem_total_mb ?? null) },
      ],
      fmt: gb,
      tick: (v) => (v / 1024).toFixed(0) + " GB",
      empty: "Nothing recorded in this range",
    });
    $("cpu-now").textContent = lastH ? `${lastH.host.cpu < 10 ? lastH.host.cpu.toFixed(1) : Math.round(lastH.host.cpu)}% now` : "";
    $("cpu-sub").textContent = lastH ? `${lastH.host.cores} cores · load ${lastH.host.load1}` : "";
    $("mem-now").textContent = lastH ? `${gb(lastH.host.mem_used_mb)} of ${gb(lastH.host.mem_total_mb)}` : "";
    $("mem-sub").textContent = lastH ? pct(lastH.host.mem_used_mb / lastH.host.mem_total_mb) : "";

    C.chart("c-pool", {
      kind: "lines",
      height: 180,
      times,
      series: [
        { name: "Running", color: S(1), values: pts.map((p) => p.queue?.running ?? null) },
        { name: "Queued", color: S(2), values: pts.map((p) => p.queue?.queued ?? null) },
        { name: "Slots", color: css("--deemph"), ref: true, values: pts.map((p) => p.queue?.concurrency ?? null) },
      ],
      fmt: (v) => compact(v),
      empty: "No agent activity in " + RANGE_NAME[state.range],
    });
    const models = new Map();
    for (const p of pts) for (const [m, c] of Object.entries(p.agent.by_model)) models.set(m, (models.get(m) || 0) + c);
    const names = [...models.keys()].sort().slice(0, 4);
    const cs = names.map((n, i) => ({ name: n.replace(/^claude-/, ""), color: S(i + 1), values: pts.map((p) => p.agent.by_model[n] ?? 0) }));
    if (models.size > 4) cs.push({ name: "Other", color: css("--deemph"), values: pts.map((p) => Object.entries(p.agent.by_model).reduce((a, [k, v]) => a + (names.includes(k) ? 0 : v), 0)) });
    C.chart("c-cost", { kind: "columns", height: 180, times, series: cs.length ? cs : [{ name: "Spend", color: S(1), values: pts.map(() => 0) }], fmt: usd, tick: usd, empty: "No model spend in " + RANGE_NAME[state.range] });
  }

  // ---------------------------------------------------------------- the feed
  function stepsLine(it, live) {
    const out = [];
    let notes = 0;
    const flush = () => {
      if (notes) out.push(notes === 1 ? "thought" : `thought ×${notes}`);
      notes = 0;
    };
    for (const s of it.steps ?? []) {
      if (s.k === "note") {
        notes++;
        continue;
      }
      flush();
      if (s.k === "tool") out.push((TOOL[s.name] ?? (() => s.name))(s) + (s.err ? " (failed)" : ""));
      else if (s.k === "commit") out.push(`saved ${s.n} change${s.n === 1 ? "" : "s"}`);
      else if (s.k === "conflict") out.push("data changed underneath, ran again");
      else if (s.k === "retry") out.push("retried");
      else if (s.k === "error") out.push("failed");
      else if (s.k === "attempt" && s.n > 1) out.push("attempt " + s.n);
      // a request handed up to a stronger model (src/duress.ts), and what that one made of it
      else if (s.k === "handup") out.push(`${(s.to ?? "").replace(/^claude-/, "")} read it from scratch`);
      else if (s.k === "verdict") out.push(s.verdict === "trick" ? "a trick" : s.verdict === "ordinary" ? "a false alarm" : s.verdict === "failed" ? "no answer" : "no verdict");
    }
    flush();
    if (live) out.push(it.state === "queued" ? "queued" : "working");
    if (!out.length) out.push("no tools");
    return out.join("  →  ");
  }

  function metaLine(it) {
    const parts = [];
    const m = it.models && Object.keys(it.models).length ? Object.entries(it.models).map(([k, c]) => k.replace(/^claude-/, "") + (c ? " " + usd(c) : "")).join(" + ") : it.model ? it.model.replace(/^claude-/, "") : "";
    if (m) parts.push(m);
    if (it.turns) parts.push(it.turns + (it.turns === 1 ? " turn" : " turns"));
    if (it.run_ms != null) parts.push(secs(it.run_ms) + (it.state === "running" ? " so far" : ""));
    if (it.queue_ms > 500) parts.push("waited " + secs(it.queue_ms));
    if (it.cost_usd && !(it.models && Object.keys(it.models).length)) parts.push(usd(it.cost_usd));
    if (it.warm != null && it.state !== "running") parts.push(it.warm ? "warm start" : "cold start");
    return parts.join(" · ");
  }

  function pre(title, value) {
    const d = el("div");
    d.append(el("h4", null, title), el("pre", null, typeof value === "string" ? value : JSON.stringify(value, null, 2)));
    return d;
  }
  const maybeJSON = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };
  function traceView(it) {
    const box = el("div", "trace");
    const { access, ...request } = it.request ?? {};
    box.append(pre("Request", { method: request.method, path: request.path, query: request.query, body: maybeJSON(request.body), user: request.user, received_at: request.received_at }));
    if (access) box.append(pre("Access context the agent was given", access));
    for (const s of it.trace ?? []) {
      if (s.kind === "tool") box.append(pre(`Tool ${s.name}${s.error ? " (error)" : ""} · ${ms(s.ms)}`, `args:   ${s.args}\nresult: ${s.result}`));
      else if (s.kind === "note") box.append(pre("Agent's note", s.text));
      else if (s.kind === "commit") box.append(pre("Saved", s.writes.join("\n")));
      else if (s.kind === "conflict") box.append(pre("Write conflict", s.key));
      else if (s.kind === "retry" || s.kind === "error") box.append(pre(s.kind === "retry" ? "Retry" : "Error", s.reason ?? s.message ?? ""));
    }
    if (it.response) box.append(pre(`Response ${it.response.status}`, maybeJSON(it.response.body)));
    if (it.error) box.append(pre("Error", it.error));
    return box;
  }

  // The run list: one line per run, newest first, at most 200 of however many are on
  // record. A row opens in place to show the run's detail, fetched when first opened.
  const KIND_NOUN = { http: ["request", "requests"], ops: ["ops check", "ops checks"], all: ["run", "runs"] };
  const details = new Map(); // ref -> the opened detail cell (kept across refreshes)
  let feedSig = "";
  const sameDay = (t) => new Date(t).toDateString() === new Date().toDateString();
  const clock = (t) => (sameDay(t) ? "" : new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " ") + new Date(t).toLocaleTimeString(undefined, { hour12: false });
  const spanTotal = (it) => (it.spans ?? []).reduce((a, x) => a + (x.ms || 0), 0);

  function detailView(it) {
    const box = el("div", "rd");
    const facts = el("dl", "rd-facts");
    const add = (k, v) => v != null && v !== "" && facts.append(el("dt", null, k), el("dd", null, String(v)));
    const live = it.state === "queued" || it.state === "running";
    add("Model", it.models && Object.keys(it.models).length ? Object.entries(it.models).map(([m, c]) => m.replace(/^claude-/, "") + (c ? " " + usd(c) : "")).join(" + ") : it.model?.replace(/^claude-/, ""));
    add("Alert level", it.level ? LEVEL_NAME[it.level] ?? it.level : null);
    add("Start", it.warm == null ? null : it.warm ? "warm" : "cold");
    add("Queued", secs(it.queue_ms));
    add("Ran", it.run_ms != null ? secs(it.run_ms) + (it.state === "running" ? " so far" : "") : null);
    add("Tokens", it.input_tokens != null ? `${compact(it.input_tokens)} in · ${compact(it.output_tokens ?? 0)} out · ${compact(it.cache_read_tokens ?? 0)} cached` : null);
    add("Attempts", it.attempts > 1 ? it.attempts : null);
    add("Steps", stepsLine(it, live));
    box.append(facts);
    if (it.spans?.length) {
      const wf = el("div", "wf");
      wf.append(...waterfall(it.spans, Math.max(1, it.queue_ms + (it.run_ms ?? 0))));
      box.append(wf);
    }
    if (it.request || it.trace) box.append(traceView(it));
    return box;
  }

  async function openRun(ref, cell) {
    try {
      const d = await getJSON("/_ia/info/run?ref=" + ref);
      cell.replaceChildren(detailView(d.run));
    } catch {
      cell.replaceChildren(el("p", "empty-note", "This run is no longer on record."));
    }
  }

  function renderFeed() {
    const items = state.feed;
    const noun = KIND_NOUN[state.feedFilter];
    $("feed-count").textContent = state.feedTotal == null ? "" : `${state.feedTotal.toLocaleString()} ${state.feedTotal === 1 ? noun[0] : noun[1]}` + (state.feedTotal > items.length ? ` · newest ${items.length} shown` : "");

    const w = $("working");
    w.textContent = "";
    const running = items.filter((it) => it.state === "running" || it.state === "queued");
    if (!running.length) w.append(el("li", "empty", "No agent running."));
    for (const it of running.slice(0, 8)) {
      const li = el("li", "t-run");
      li.append(el("span", "dot"), el("span", null, label(it.route)), el("span", "sub", [it.state === "running" ? "working" : "queued", it.run_ms != null ? secs(it.run_ms) : ""].filter(Boolean).join(" · ")));
      w.append(li);
    }

    // Rebuild only when something a row shows has changed: an open row and the scroll
    // position survive the 3-second refresh.
    const sig = state.feedFilter + "|" + items.map((it) => it.ref + it.state + (it.state === "running" ? Math.floor((it.run_ms ?? 0) / 1000) : "")).join(",");
    if (sig === feedSig) return;
    feedSig = sig;
    const body = $("feed");
    body.textContent = "";
    $("feed-empty").hidden = items.length > 0;
    $("feed-wrap").hidden = !items.length;
    const longest = Math.max(1, ...items.map(spanTotal));
    for (const it of items) {
      const [tone, text] = outcome(it);
      const tr = el("tr", "run t-" + (tone || "idle") + (!state.firstFeed && !state.seen.has(it.ref) ? " new" : ""));
      state.seen.add(it.ref);
      const first = el("td", "c-dot");
      first.append(el("span", "dot"));
      const time = el("td", "c-time", clock(it.created_at));
      time.title = ago(it.created_at);
      const line = el("td", "c-strip");
      if (it.spans?.length) line.append(strip(it.spans, spanTotal(it) / longest));
      const total = it.run_ms != null ? it.queue_ms + it.run_ms : null;
      const what = el("td", "c-what", label(it.route));
      if (it.level && it.level !== "calm") {
        const tag = el("span", "lvl-tag lv-" + it.level, it.level === "attack" ? "attack" : "elevated");
        tag.title = `Ran at alert level ${LEVEL_NAME[it.level] ?? it.level}: on the model for that level`;
        what.append(tag);
      }
      if (it.decoy) {
        // the owner's view only: everyone else sees a decoy as its status
        const tag = el("span", "lvl-tag decoy-tag", "decoy");
        tag.title = "Answered with a decoy: a made-up response with canary tokens in it. Only the site's owner sees this.";
        what.append(tag);
      }
      if (it.tripped) {
        // public: a tripwire found what this run wrote false (src/tripwires.ts)
        const tag = el("span", "lvl-tag trip-tag", "fooled");
        tag.title = "A tripwire caught this run: the app's own checks found what it wrote false, in the requester's favour.";
        what.append(tag);
      }
      tr.append(first, time, what, el("td", "c-num", text), el("td", "c-num", total != null ? secs(total) : "–"), el("td", "c-num", it.turns ?? "–"), el("td", "c-num", it.cost_usd ? usd(it.cost_usd) : "–"), line, el("td", "c-open"));
      tr.tabIndex = 0;
      tr.setAttribute("role", "button");
      const detail = el("tr", "run-detail-row");
      const cell = details.get(it.ref) ?? el("td");
      cell.colSpan = 9;
      detail.append(cell);
      const set = (open) => {
        tr.setAttribute("aria-expanded", String(open));
        detail.hidden = !open;
        if (!open) return state.open.delete(it.ref);
        state.open.add(it.ref);
        if (!details.has(it.ref)) {
          details.set(it.ref, cell);
          cell.append(el("p", "empty-note", "Loading"));
          openRun(it.ref, cell);
        }
      };
      set(state.open.has(it.ref));
      const toggle = () => set(detail.hidden);
      tr.addEventListener("click", toggle);
      tr.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()));
      body.append(tr, detail);
    }
    for (const ref of [...details.keys()]) if (!items.some((it) => it.ref === ref)) details.delete(ref), state.open.delete(ref);
    state.firstFeed = false;
  }

  // ---------------------------------------------------------------- visitors
  const TRAFFIC_LISTS = [
    ["paths", "Pages"],
    ["referrers", "Came from"],
    ["browsers", "Browsers"],
    ["systems", "Operating systems"],
    ["devices", "Devices"],
  ];
  function renderTraffic() {
    const t = state.overview?.traffic;
    $("traffic").hidden = !t;
    if (!t) return;
    const w = state.range <= 86_400 ? t.day : state.range <= 604_800 ? t.week : t.month;
    $("traffic-sub").textContent = w.hours === 24 ? "24 hours" : w.hours === 168 ? "7 days" : "30 days";
    const totals = $("traffic-totals");
    totals.textContent = "";
    totals.append(stat("Page views", compact(w.totals.page_views ?? 0)), stat("Visitors", compact(w.totals.visitors ?? 0)), stat("Sessions", compact(w.totals.sessions ?? 0)));
    const lists = $("traffic-lists");
    lists.textContent = "";
    for (const [key, title] of TRAFFIC_LISTS) {
      const rows = w[key] ?? [];
      const box = el("div", "tlist");
      box.append(el("h3", null, title));
      if (!rows.length) box.append(el("p", "empty-note", "None"));
      const max = Math.max(1, ...rows.map((r) => r.page_views));
      const ol = el("ol");
      for (const r of rows) {
        const li = el("li");
        li.title = `${r.name}: ${r.page_views} page view${r.page_views === 1 ? "" : "s"}, ${r.visitors} visitor${r.visitors === 1 ? "" : "s"}`;
        const track = el("span", "tbar");
        const fill = el("span", "tfill");
        fill.style.width = Math.max(2, (r.page_views / max) * 100) + "%";
        track.append(fill);
        li.append(el("span", "tname", r.name), track, el("span", "tval", compact(r.page_views)));
        ol.append(li);
      }
      if (rows.length) box.append(ol);
      lists.append(box);
    }
  }

  // ---------------------------------------------------------------- models, safeguards, ops
  const OPS_SHORT = 4;
  function renderOverview() {
    const o = state.overview;
    if (!o) return;
    renderTraffic();
    const md = o.models.default;
    const kv = $("models");
    kv.textContent = "";
    const add = (k, v) => kv.append(el("dt", null, k), el("dd", null, v));
    const short = (m) => (m ? m.replace(/^claude-/, "") : "none");
    const turns = (slot, head) => (o.models.rotation?.[slot]?.[0] === head ? o.models.rotation[slot].map(short).join(" ⇄ ") : short(head));
    add("Request model", `${turns("default", md.model)}, ${md.effort} effort`);
    add("Advisor", short(md.advisor_model));
    add("Fallback", short(md.fallback_model));
    add("Ops model", `${turns("ops", o.models.ops.model)}, ${o.models.ops.effort} effort`);
    add("Agent pool", `${o.concurrency} slots${o.worker_alive ? "" : " · worker down"}`);
    add("Served by", o.edge.provider === "vercel" ? "Vercel, in front of one container" : o.edge.provider === "nginx" ? "nginx, on one machine" : "the gateway itself");
    add("Edge cache", !o.edge.enabled ? "off" : o.edge.synced ? `synced, ${o.edge.routes} paths` : "short TTL");
    add("Blocked now", String(o.restricted_now));
    add("Escalated, 24 h", String(o.escalations_24h));
    if (o.database) add("Database", o.database.tables.map((t) => `${t.name} ${compact(t.rows)}`).join(" · ") + ` · schema v${o.database.migrations}`);
    add("Agent jobs, 24 h", compact(o.jobs_24h));

    const ops = $("ops");
    ops.textContent = "";
    if (!o.events.length) ops.append(el("li", "empty-note", "No checks yet."));
    for (const e of state.opsAll ? o.events : o.events.slice(0, OPS_SHORT)) {
      const d = e.data ?? {};
      let tone, text;
      if (e.kind === "ops.check") [tone, text] = [d.healthy ? "good" : "warn", (d.summary ?? "") + (d.actions?.length ? " Actions: " + d.actions.join("; ") : "")];
      else if (e.kind === "knob.changed") [tone, text] = ["warn", `Changed ${d.name}: ${d.from} → ${d.to}. ${d.reason ?? ""}`];
      else if (e.kind === "alert.level") [tone, text] = [LEVEL_TONE[d.to] ?? "idle", `Alert level ${LEVEL_NAME[d.from] ?? d.from} → ${LEVEL_NAME[d.to] ?? d.to}` + (d.source === "operator" ? ", held by the operator" : d.source === "ops" ? ", raised by the ops agent" : d.why?.length ? ": " + d.why.join(", ") : "")];
      else [tone, text] = ["idle", e.kind.replace(/[._]/g, " ")];
      const li = el("li", "t-" + tone);
      li.append(el("span", "dot"), el("span", "when", ago(e.at)), el("span", null, text));
      ops.append(li);
    }
    const more = $("ops-more");
    more.hidden = o.events.length <= OPS_SHORT;
    more.textContent = state.opsAll ? "Show fewer" : `Show all ${o.events.length}`;
  }

  // ---------------------------------------------------------------- data
  // A token in the URL (?token=...) is passed once; the gateway turns it into a cookie.
  let token = new URLSearchParams(location.search).get("token");
  if (token) history.replaceState(null, "", location.pathname);
  async function getJSON(url) {
    const u = token ? url + (url.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(token) : url;
    const r = await fetch(u, { credentials: "same-origin", headers: { accept: "application/json" } });
    token = null;
    if (!r.ok) throw new Error(url + " " + r.status);
    const j = await r.json();
    if (j.admin !== state.admin) {
      state.admin = !!j.admin;
      $("admin-badge").hidden = !state.admin;
    }
    return j;
  }

  const setLive = (live, text) => {
    $("live").classList.toggle("on", live);
    $("live-text").textContent = text;
  };

  async function loadSeries() {
    try {
      const d = await getJSON("/_ia/info/series?range=" + state.range + (state.range <= 300 ? "&step=1" : ""));
      state.points = d.points;
      state.step = d.step;
      render();
      if (state.range > 300) setLive(true, new Date().toLocaleTimeString());
    } catch {
      setLive(false, "Offline");
    }
  }
  async function loadAgent() {
    try {
      state.agent = await getJSON("/_ia/info/agent?range=" + state.range);
      renderAgent();
    } catch {}
  }
  async function loadFeed() {
    try {
      const kind = state.feedFilter;
      const d = await getJSON("/_ia/info/feed?kind=" + kind);
      if (kind !== state.feedFilter) return; // the filter changed while this was loading
      state.feed = d.items;
      state.feedTotal = d.total;
      renderFeed();
    } catch {}
  }
  async function loadAlert() {
    try {
      state.alert = await getJSON("/_ia/info/alert");
      renderAlert();
    } catch {}
  }
  async function loadBudget() {
    try {
      state.budget = await getJSON("/_ia/info/budget");
      renderBudget();
    } catch {}
  }
  async function loadReflexes() {
    try {
      state.reflexes = await getJSON("/_ia/info/reflexes");
      renderReflexes();
    } catch {}
  }
  async function loadDecoys() {
    try {
      state.decoys = await getJSON("/_ia/info/decoys");
      renderDecoys();
    } catch {}
  }
  async function loadArena() {
    try {
      state.arena = await getJSON("/_ia/info/arena");
      renderArena();
    } catch {}
  }
  async function loadDuress() {
    try {
      state.duress = await getJSON("/_ia/info/duress");
      renderDuress();
    } catch {}
  }
  async function loadTraps() {
    try {
      state.traps = await getJSON("/_ia/info/traps");
      renderTraps();
    } catch {}
  }
  async function loadTrip() {
    try {
      state.trip = await getJSON("/_ia/info/tripwires");
      renderTrip();
    } catch {}
  }
  async function loadBlast() {
    try {
      state.blast = await getJSON("/_ia/info/grants");
      renderBlast();
    } catch {}
  }
  async function loadReleases() {
    try {
      state.releases = await getJSON("/_ia/info/releases");
      renderReleases();
    } catch {}
  }
  async function loadBench() {
    try {
      state.bench = await getJSON("/_ia/info/bench");
      renderBench();
    } catch {}
  }
  async function loadOverview() {
    try {
      state.overview = await getJSON("/_ia/info/overview");
      renderOverview();
    } catch {}
  }

  function stream(live) {
    state.es?.close();
    state.es = null;
    if (!live) return;
    const es = new EventSource("/_ia/info/stream");
    let queued = false;
    es.onopen = () => setLive(true, "Live");
    es.onmessage = (ev) => {
      state.points.push(JSON.parse(ev.data));
      const from = Date.now() - state.range * 1000;
      while (state.points.length && state.points[0].t < from) state.points.shift();
      if (!queued) {
        queued = true;
        requestAnimationFrame(() => ((queued = false), render()));
      }
    };
    es.onerror = () => setLive(false, "Reconnecting");
    state.es = es;
  }

  async function setRange(r) {
    state.range = r;
    for (const b of $("ranges").querySelectorAll("button")) b.setAttribute("aria-checked", String(Number(b.dataset.range) === r));
    for (const t of state.timers) clearInterval(t);
    state.timers = [];
    $("main").classList.add("loading"); // keep the frame: the old render stays, dimmed, until the new one lands
    renderTraffic();
    await Promise.all([loadSeries(), loadAgent()]);
    $("main").classList.remove("loading");
    stream(r <= 300);
    const visible = (f) => () => !document.hidden && f();
    if (r > 300) state.timers.push(setInterval(visible(loadSeries), 15_000));
    state.timers.push(setInterval(visible(loadAgent), 10_000), setInterval(visible(loadFeed), 3000), setInterval(visible(loadOverview), 10_000), setInterval(visible(loadAlert), 5000), setInterval(visible(loadDecoys), 10_000), setInterval(visible(loadReflexes), 5000), setInterval(visible(loadBudget), 10_000), setInterval(visible(loadReleases), 15_000), setInterval(visible(loadBlast), 15_000), setInterval(visible(loadTrip), 10_000), setInterval(visible(loadTraps), 15_000), setInterval(visible(loadDuress), 10_000), setInterval(visible(loadArena), 15_000), setInterval(visible(loadBench), 30_000));
  }

  for (const b of $("ranges").querySelectorAll("button")) b.addEventListener("click", () => setRange(Number(b.dataset.range)));
  for (const b of $("feed-filter").querySelectorAll("button"))
    b.addEventListener("click", () => {
      state.feedFilter = b.dataset.f;
      for (const x of $("feed-filter").querySelectorAll("button")) x.setAttribute("aria-checked", String(x === b));
      state.firstFeed = true;
      loadFeed();
    });
  $("wf-prev").addEventListener("click", () => (state.runIx--, renderPhases()));
  $("wf-next").addEventListener("click", () => (state.runIx++, renderPhases()));
  $("ops-more").addEventListener("click", () => ((state.opsAll = !state.opsAll), renderOverview()));
  let rz;
  // Only a change of width redraws: on a phone, the browser's bars coming and going as the page
  // scrolls change the height, and the charts shouldn't be rebuilt for that.
  let rzW = innerWidth;
  addEventListener("resize", () => innerWidth !== rzW && ((rzW = innerWidth), clearTimeout(rz), (rz = setTimeout(() => (render(), renderAgent(), renderBudget()), 150))));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => (render(), renderAgent(), renderBudget()));
  document.addEventListener("visibilitychange", () => !document.hidden && (loadFeed(), loadOverview(), loadAgent(), loadAlert(), loadReflexes(), loadDecoys(), loadBudget(), loadReleases(), loadBlast(), loadTrip(), loadTraps(), loadDuress(), loadArena(), loadBench()));

  loadBench();
  loadAlert();
  loadReflexes();
  loadBudget();
  loadDecoys();
  loadReleases();
  loadBlast();
  loadTrip();
  loadDuress();
  loadTraps();
  loadArena();
  loadOverview();
  loadFeed();
  setRange(state.range);
})();
