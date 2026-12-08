"use strict";
// intelligent-app dashboard. Data: /_ia/obs/series (time series), /_ia/obs/stream
// (one point per second, live view), /_ia/obs/overview (tables). No libraries:
// small SVG charts with a crosshair tooltip, keyboard support and a table view.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const SVG = "http://www.w3.org/2000/svg";
  const sv = (tag, attrs = {}) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  const css = (name) => getComputedStyle(document.body).getPropertyValue(name).trim();

  const { compact, ms, usd, pct, ago, merge, quantile, chart, spark } = window.IACharts;

  // ---------- tiers ----------
  // Fixed slot order (color follows the entity, never its rank).
  const TIER_SERIES = [
    { key: "agent", name: "Agent", slot: 1, of: ["agent", "coalesced", "pending"] },
    { key: "edge", name: "Edge cache", slot: 2, of: ["edge"] },
    { key: "bff", name: "Gateway's own refusals", slot: 3, of: ["gateway", "bff"] }, // bff: the app's own code, in data from before it was removed
    { key: "gw", name: "Gateway cache, handlers & reflexes", slot: 4, of: ["cache", "handler", "reflex"] },
    { key: "static", name: "Static files", slot: 5, of: ["static"] },
  ];
  const API_TIERS = ["edge", "gateway", "bff", "cache", "handler", "reflex", "agent", "coalesced", "pending"];
  const NO_MODEL = ["edge", "gateway", "bff", "cache", "handler", "reflex"];
  const sum = (p, keys) => keys.reduce((a, k) => a + (p.req[k] || 0), 0);

  // ---------- state ----------
  const state = { range: 300, step: 1, points: [], overview: null, es: null, timer: null, loading: false, };

  // =====================================================================
  // Render
  // =====================================================================
  function render() {
    const pts = state.points;
    const step = state.step;
    const times = pts.map((p) => p.t);
    const S = (n) => css("--series-" + n);
    const rate = (p, keys) => sum(p, keys) / (p.span || step);

    // ---- hero + tiles (whole range) ----
    const tot = {};
    for (const p of pts) for (const [k, v] of Object.entries(p.req)) tot[k] = (tot[k] || 0) + v;
    const apiN = API_TIERS.reduce((a, k) => a + (tot[k] || 0), 0);
    const noModel = NO_MODEL.reduce((a, k) => a + (tot[k] || 0), 0);
    $("hero-v").textContent = apiN ? pct(noModel / apiN) : "–";
    $("hero-sub").textContent = apiN
      ? `${compact(noModel)} of ${compact(apiN)} API requests in this range never reached the model.`
      : "Share of API requests answered without a new run: an answer a model already gave (the edge and gateway caches), a reflex it taught, or the gateway's own refusals.";

    const spanS = pts.reduce((a, p) => a + (p.span || step), 0) || 1;
    const allN = Object.values(tot).reduce((a, b) => a + b, 0) - (tot.poll || 0);
    const apiLat = merge(pts.flatMap((p) => API_TIERS.map((k) => p.lat[k])));
    const runs = pts.reduce((a, p) => a + p.agent.runs, 0);
    const failed = pts.reduce((a, p) => a + p.agent.failed, 0);
    const cost = pts.reduce((a, p) => a + p.agent.cost, 0);
    const turned = (tot.limited || 0) + (tot.blocked || 0) + (tot.shed || 0);
    const err5 = pts.reduce((a, p) => a + p.status["5xx"], 0);
    const last = [...pts].reverse().find((p) => p.queue && p.proc) ?? null;
    const series = (f) => groupForSpark(pts, f);
    const tiles = [
      ["Requests per second", compact(allN / spanS), "all traffic through nginx", series((p) => sum(p, Object.keys(p.req).filter((k) => k !== "poll")) / (p.span || step))],
      ["Edge cache hits", apiN ? pct((tot.edge || 0) / apiN) : "–", `${compact(tot.edge || 0)} from nginx alone`, series((p) => p.req.edge || 0)],
      ["API latency, p95", ms(quantile(apiLat, 0.95)), "p50 " + ms(quantile(apiLat, 0.5)), series((p) => quantile(merge(API_TIERS.map((k) => p.lat[k])), 0.95))],
      ["Agent runs", compact(runs), failed ? `${failed} failed` : runs ? "none failed" : "in this range", series((p) => p.agent.runs)],
      ["Agent queue", last ? `${last.queue.queued} waiting` : "–", last ? `${last.queue.running} running of ${last.queue.concurrency} slots` : "", series((p) => p.queue?.queued ?? 0)],
      ["Model spend", usd(cost), usd((cost * 3600) / spanS) + " per hour at this rate", series((p) => p.agent.cost)],
      ["Turned away · 5xx", `${compact(turned)} · ${compact(err5)}`, "limited, blocked or shed · errors", series((p) => (p.req.limited || 0) + (p.req.blocked || 0) + (p.req.shed || 0) + p.status["5xx"])],
      ["Gateway CPU", last?.proc ? last.proc.gw_cpu + "%" : "–", last?.proc ? `gateway ${last.proc.gw_rss} MB · worker ${last.proc.wk_rss ?? "–"} MB` : "", series((p) => p.proc?.gw_cpu ?? null)],
    ];
    const tbox = $("tiles");
    tbox.textContent = "";
    for (const [label, v, d, sp] of tiles) {
      const t = el("div", "tile");
      t.append(el("div", "label", label), el("div", "v", v), el("div", "d", d), spark(sp));
      tbox.append(t);
    }

    // ---- where answered ----
    chart("c-tiers", {
      kind: "area",
      times,
      series: TIER_SERIES.map((s) => ({ name: s.name, color: S(s.slot), values: pts.map((p) => rate(p, s.of)) })),
      fmt: (v) => compact(v) + "/s",
      tipExtra: (i) => {
        const p = pts[i];
        const extra = (p.req.limited || 0) + (p.req.blocked || 0) + (p.req.shed || 0) + (p.req.error || 0);
        return extra ? [{ color: css("--critical"), name: "Turned away or failed", value: compact(extra / (p.span || step)) + "/s" }] : [];
      },
      empty: "No requests in this range yet",
    });

    // ---- latency (same entity colors as above) ----
    chart("c-lat", {
      kind: "lines",
      log: true,
      times,
      series: [
        { name: "Agent run", color: S(1), values: pts.map((p) => quantile(p.agent.run, 0.95)) },
        { name: "Edge cache", color: S(2), values: pts.map((p) => quantile(p.lat.edge, 0.95)) },
        { name: "Gateway's own refusals", color: S(3), values: pts.map((p) => quantile(p.lat.gateway ?? p.lat.bff, 0.95)) },
      ],
      fmt: ms,
      tick: (v) => (v < 1000 ? compact(v) : compact(v / 1000) + "s"),
      empty: "No latency samples in this range yet",
    });

    // ---- agent pool ----
    chart("c-pool", {
      kind: "lines",
      times,
      series: [
        { name: "Running", color: S(1), values: pts.map((p) => p.queue?.running ?? null) },
        { name: "Waiting in queue", color: S(2), values: pts.map((p) => p.queue?.queued ?? null) },
        { name: "Slots", color: css("--deemph"), ref: true, values: pts.map((p) => p.queue?.concurrency ?? null) },
      ],
      fmt: (v) => compact(v),
      empty: "No agent activity in this range yet",
    });

    // ---- model spend by model (stable color per model: sorted names, max 4 + Other) ----
    const models = new Map();
    for (const p of pts) for (const [mname, c] of Object.entries(p.agent.by_model)) models.set(mname, (models.get(mname) || 0) + c);
    const names = [...models.keys()].sort();
    const top = names.slice(0, 4);
    const costSeries = top.map((name, i) => ({ name, color: S(i + 1), values: pts.map((p) => p.agent.by_model[name] ?? 0) }));
    if (names.length > 4) costSeries.push({ name: "Other", color: css("--deemph"), values: pts.map((p) => Object.entries(p.agent.by_model).reduce((a, [k, v]) => a + (top.includes(k) ? 0 : v), 0)) });
    chart("c-cost", { kind: "columns", times, series: costSeries.length ? costSeries : [{ name: "Spend", color: S(1), values: pts.map(() => 0) }], fmt: usd, tick: usd, empty: "No model spend in this range" });

    // ---- nginx connections ----
    chart("c-conn", {
      kind: "lines",
      times,
      series: [{ name: "Active connections", color: S(1), values: pts.map((p) => p.nginx?.active ?? null) }],
      fmt: (v) => compact(v),
      tipExtra: (i) => {
        const g = pts[i].nginx;
        return g ? [{ color: "transparent", name: `reading ${g.reading} · writing ${g.writing} · idle keep-alive ${g.waiting}`, value: "" }] : [];
      },
      empty: "nginx status not reachable (dev mode, or stub_status not configured)",
    });

    // ---- routes table ----
    const routes = {};
    for (const p of pts)
      for (const [r, v] of Object.entries(p.routes)) {
        const o = (routes[r] ??= { n: 0, edge: 0, ms: 0 });
        o.n += v.n;
        o.edge += v.edge;
        o.ms += v.ms;
      }
    const rb = $("routes").tBodies[0];
    rb.textContent = "";
    const rows = Object.entries(routes).sort((a, b) => b[1].n - a[1].n).slice(0, 15);
    if (!rows.length) rb.append(emptyRow(4, "No API traffic in this range"));
    for (const [r, v] of rows) {
      const tr = el("tr");
      const td = el("td");
      td.append(el("code", null, r));
      const origin = v.n - v.edge;
      tr.append(td, el("td", "num", compact(v.n)), el("td", "num", pct(v.edge / v.n)), el("td", "num", origin ? ms((v.ms - 0) / Math.max(1, origin)) : "–"));
      rb.append(tr);
    }
    renderHealth();
  }

  function groupForSpark(pts, f) {
    const n = 24;
    if (pts.length <= n) return pts.map(f);
    const size = Math.ceil(pts.length / n);
    const out = [];
    for (let i = 0; i < pts.length; i += size) {
      const chunk = pts.slice(i, i + size).map(f).filter((v) => v != null);
      out.push(chunk.length ? chunk.reduce((a, b) => a + b, 0) / chunk.length : null);
    }
    return out;
  }

  const emptyRow = (cols, text) => {
    const tr = el("tr");
    const td = el("td", "muted", text);
    td.colSpan = cols;
    tr.append(td);
    return tr;
  };

  function status(cls, label) {
    const s = el("span", "status " + cls);
    s.append(el("i"), document.createTextNode(label));
    return s;
  }

  function renderHealth() {
    const o = state.overview;
    const last = state.points[state.points.length - 1];
    const h = $("health");
    let cls = "good", text = "All systems normal";
    const recent = state.points.slice(-60);
    const err = recent.reduce((a, p) => a + p.status["5xx"], 0);
    const al = o?.alert;
    if (last?.proc && !last.proc.wk_alive) (cls = "crit"), (text = "Agent worker is down");
    else if (al && al.level !== "calm") {
      // src/threat.ts: every request runs on the level's model until it calms down
      const why = al.source === "operator" ? "held by you (ia alert auto ends it)" : (al.why_text ?? []).join(", ");
      (cls = al.level === "attack" ? "crit" : "warn"), (text = `Alert level ${al.level === "attack" ? "attack" : "elevated"}${why ? ": " + why : ""}`);
    }
    else if (o && o.edge.enabled && !o.edge.synced) (cls = "warn"), (text = "Edge cache not in sync: using short TTLs");
    else if (err > 0) (cls = "warn"), (text = `${err} server errors in the last minute`);
    else if (last?.queue && last.queue.queued > 0 && last.queue.running >= last.queue.concurrency) (cls = "warn"), (text = "Agent pool saturated: requests are queueing");
    h.className = "health " + cls;
    $("health-text").textContent = text;
  }

  function renderOverview() {
    const o = state.overview;
    if (!o) return;
    $("app-name").textContent = o.app + " · intelligent-app";
    document.title = o.app + " · dashboard";
    const md = o.models.default;
    $("models-line").textContent = `default ${md.model} (${md.effort})` + (md.advisor_model ? ` · advisor ${md.advisor_model}` : "") + (md.fallback_model ? ` · fallback ${md.fallback_model}` : "") + ` · ops ${o.models.ops.model}`;

    // edge
    const e = o.edge;
    const pill = $("edge-pill");
    pill.textContent = "";
    pill.append(status(!e.enabled ? "" : e.synced ? "good" : "warn", !e.enabled ? "Off" : e.synced ? "In sync" : "Not in sync"));
    const kv = $("edge-kv");
    kv.textContent = "";
    const add = (k, v) => kv.append(el("dt", null, k), el("dd", null, v));
    add("State version", compact(e.epoch));
    add("Pushes to nginx", `${compact(e.pushes)} (last took ${e.last_push_ms ?? "–"} ms)` + (e.failures ? `, ${e.failures} failed` : ""));
    if (e.last_error) add("Last error", e.last_error);
    add("nginx log stream", o.nginx_connected ? "receiving" : "no lines in the last 5 s");
    if (o.database) add("App database", o.database.tables.map((t) => `${t.name} ${compact(t.rows)}`).join(" · ") + ` · ${o.database.migrations} migrations` + (o.database.pending?.length ? ` · ${o.database.pending.length} pending` : "") + ` · ${compact(o.database.bytes / 1024)} KB`);
    if (o.analytics) add("Analytics stored", `${compact(o.analytics.seconds)} s · ${compact(o.analytics.minutes)} min · ${compact(o.analytics.hours)} h points`);
    const eb = $("edge-routes").tBodies[0];
    eb.textContent = "";
    if (!o.edge_routes.length) eb.append(emptyRow(2, "No shareable reads seen yet"));
    for (const r of o.edge_routes) {
      const tr = el("tr");
      const a = el("td");
      a.append(el("code", null, r.route));
      const b = el("td", "wrap");
      b.append(r.deps === "-" ? document.createTextNode("time-based only (stale_ok)") : r.deps === "" ? document.createTextNode("nothing: cached until the next deploy") : el("code", null, r.deps.split(",").join(", ")));
      tr.append(a, b);
      eb.append(tr);
    }

    // jobs
    const jb = $("jobs").tBodies[0];
    jb.textContent = "";
    if (!o.jobs.length) jb.append(emptyRow(7, "No agent runs yet"));
    for (const j of o.jobs) {
      const tr = el("tr");
      const outcome =
        j.state === "running" ? status("run", "Running") : j.state === "queued" ? status("", "Queued") : j.state === "failed" ? status("crit", "Failed") : status("good", "Done");
      if (j.error && j.state === "failed") outcome.title = j.error;
      const models = j.model_usage && Object.keys(j.model_usage).length ? Object.entries(j.model_usage).map(([k, u]) => `${k} ${usd(u.cost_usd)}`).join(" · ") : j.model ?? "–";
      const dur = j.finished_at && j.started_at ? ms(j.finished_at - j.started_at) : j.started_at ? ms(Date.now() - j.started_at) + "…" : "–";
      const route = el("td");
      route.append(el("code", null, j.kind === "ops" ? "ops check" : j.route));
      tr.append(el("td", null, ago(j.created_at)), route, el("td"), el("td", "wrap", models), el("td", "num", j.turns ?? "–"), el("td", "num", dur), el("td", "num", usd(j.cost_usd)));
      tr.children[2].append(outcome);
      jb.append(tr);
    }

    // restrictions
    const rsb = $("restrictions").tBodies[0];
    rsb.textContent = "";
    if (!o.restrictions?.length) rsb.append(emptyRow(4, "Nobody is restricted right now"));
    for (const r of o.restrictions ?? []) {
      const tr = el("tr");
      const c = el("td");
      c.append(el("code", null, r.client));
      tr.append(c, el("td", null, ago(r.created_at)), el("td", null, new Date(r.until).toLocaleTimeString()), el("td", "wrap", (r.by === "canary" ? "canary token: " : "") + r.reason));
      rsb.append(tr);
    }

    // the support desk: what visitors wrote, how the agent filed it, what it replied
    const tkb = $("tickets").tBodies[0];
    tkb.textContent = "";
    if (!o.tickets?.length) tkb.append(emptyRow(5, "No tickets yet"));
    for (const t of o.tickets ?? []) {
      const tr = el("tr");
      const who = [t.player ? `player ${t.player}` : `visitor ${t.visitor}`, t.appeal ? "appeal" : "", t.about ? `about ${t.about}` : ""].filter(Boolean).join(" · ");
      const wrote = el("td", "wrap", t.message || "–");
      wrote.title = who;
      const filed = el("td", "wrap", t.category);
      if (t.summary) filed.title = t.summary;
      const outcome = t.outcome === "unblocked" ? status("good", "Unblocked") : t.outcome === "declined" ? status("warn", "Declined") : t.outcome === "escalated" ? status("warn", "Escalated") : status("", "Answered");
      tr.append(el("td", null, ago(t.at)), wrote, filed, el("td"), el("td", "wrap", t.reply || "–"));
      tr.children[3].append(outcome);
      tkb.append(tr);
    }

    // releases: every deploy, rollback and rollforward, and whether the ops agent could roll back now
    const rel = o.releases;
    const rlb = $("releases").tBodies[0];
    rlb.textContent = "";
    if (rel) {
      const sv = rel.serving ?? {};
      const behind = [["gateway", sv.gateway], ["worker", sv.worker]].filter(([, id]) => id && rel.live && id !== rel.live.id).map(([p, id]) => `the ${p} still runs ${id}`);
      $("rel-check").textContent = rel.live
        ? `Live: ${rel.live.id}${rel.live.label ? ` (${rel.live.label})` : ""}, ${rel.live.how} by ${rel.live.by}. ` +
          (behind.length ? `Not every process has it: ${behind.join(", ")} (see release.load_failed below). ` : "") +
          (rel.check.possible ? `The ops agent could roll back now, to ${rel.check.to}.` : `The ops agent can't roll back now: ${rel.check.why_not}.`)
        : "";
      if (!rel.changes.length) rlb.append(emptyRow(5, "Nothing deployed yet"));
      for (const c of rel.changes) {
        const tr = el("tr");
        const kind = c.how === "rollback" ? status("crit", "Rollback") : c.how === "rollforward" ? status("warn", "Rollforward") : status("good", "Deploy");
        const ids = el("td");
        ids.append(el("code", null, c.release), ...(c.prev ? [el("span", "muted", " from "), el("code", null, c.prev)] : []));
        tr.append(el("td", null, ago(c.at)), el("td"), ids, el("td", null, c.by), el("td", "wrap", c.reason || "–"));
        tr.children[1].append(kind);
        rlb.append(tr);
      }
    }

    // events
    const evb = $("events").tBodies[0];
    evb.textContent = "";
    if (!o.events.length) evb.append(emptyRow(4, "Nothing logged yet"));
    for (const ev of o.events) {
      const tr = el("tr");
      const lvl = ev.level === "error" ? status("crit", "Error") : ev.level === "warn" ? status("warn", "Warning") : status("", "Info");
      const d = ev.data || {};
      const detail = ev.kind === "ops.check" ? `${d.healthy ? "healthy" : "unhealthy"}: ${d.summary ?? ""}${d.actions?.length ? " · " + d.actions.join("; ") : ""}` : ev.kind === "knob.changed" ? `${d.name}: ${JSON.stringify(d.from)} → ${JSON.stringify(d.to)}${d.reason ? " (" + d.reason + ")" : ""}` : JSON.stringify(d).slice(0, 220);
      const k = el("td");
      k.append(el("code", null, ev.kind));
      tr.append(el("td", null, ago(ev.at)), el("td"), k, el("td", "wrap", detail));
      tr.children[1].append(lvl);
      evb.append(tr);
    }
    renderHealth();
  }

  // =====================================================================
  // Data
  // =====================================================================
  async function getJSON(url) {
    const r = await fetch(url, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (r.status === 403) {
      $("health").className = "health crit";
      $("health-text").textContent = "Not authorised: open /_ia/dash?token=… once";
      throw new Error("forbidden");
    }
    if (!r.ok) throw new Error(url + " " + r.status);
    return r.json();
  }

  async function loadSeries() {
    $("main").classList.add("loading"); // refetch keeps the frame (no skeleton flash)
    try {
      const d = await getJSON("/_ia/obs/series?range=" + state.range + (state.range <= 300 ? "&step=1" : ""));
      state.step = d.step;
      state.points = d.points;
      render();
      $("updated").textContent = "Updated " + new Date().toLocaleTimeString();
    } finally {
      $("main").classList.remove("loading");
    }
  }

  async function loadOverview() {
    state.overview = await getJSON("/_ia/obs/overview");
    renderOverview();
  }

  function live(on) {
    state.es?.close();
    state.es = null;
    if (!on) return;
    const es = new EventSource("/_ia/obs/stream");
    let pending = false;
    es.onmessage = (ev) => {
      const p = JSON.parse(ev.data);
      state.points.push(p);
      const from = Date.now() - state.range * 1000;
      while (state.points.length && state.points[0].t < from) state.points.shift();
      if (!pending) {
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          render();
          $("updated").textContent = "Live · " + new Date().toLocaleTimeString();
        });
      }
    };
    es.onerror = () => ($("updated").textContent = "Live stream reconnecting…");
    state.es = es;
  }

  async function setRange(r) {
    state.range = r;
    for (const b of $("ranges").querySelectorAll("button")) b.setAttribute("aria-checked", String(Number(b.dataset.range) === r));
    $("ranges").querySelector('[aria-checked="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" }); // on a phone the row scrolls
    clearInterval(state.timer);
    try {
      await loadSeries();
    } catch {}
    live(r <= 300);
    state.timer = setInterval(() => {
      if (document.hidden) return;
      if (r > 300) loadSeries().catch(() => {});
      loadOverview().catch(() => {});
    }, r > 300 ? 10_000 : 5_000);
  }

  for (const b of $("ranges").querySelectorAll("button")) b.addEventListener("click", () => setRange(Number(b.dataset.range)));
  let rz;
  // Only a change of width redraws: on a phone, the browser's bars coming and going as the page
  // scrolls change the height, and the charts shouldn't be rebuilt for that.
  let rzW = innerWidth;
  addEventListener("resize", () => innerWidth !== rzW && ((rzW = innerWidth), clearTimeout(rz), (rz = setTimeout(render, 150))));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => render());

  setRange(300);
  loadOverview().catch(() => {});
})();
