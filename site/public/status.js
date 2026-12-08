"use strict";
// A request to the model-served backend, and what it is doing while you wait. Shared by the quiz
// (quiz.js) and /arena. Provides window.IAStatus:
//
//   api(path, opts, onProgress) -> { status, body, ran, via }
//     One request through the 202-then-poll protocol. A request a model has to read comes back
//     202 {status: "pending", poll, progress}; `progress` (src/progress.ts) says who has it and
//     what it has done so far. Each poll sends back the `v` it last saw (?seen=), and the gateway
//     answers as soon as there is something new, so every step reaches the page as it happens.
//     `ran`: the model that answered, from the x-ia-* headers; `via`: which layer answered
//     (x-ia-path: agent, cache, reflex, blocked, budget...); `job`: the job that answered,
//     whose whole run the panel fetches once it has (GET /_ia/jobs/<id>/run).
//
//   create({ what, open }) -> { el, sending(), progress(p), done(result), fail(text), clear() }
//     A panel for one request that stays under the answer. While the request is out: a headline
//     with a running clock, a rail of the stages it has been through (sent, in line, reading,
//     working, handed up, answered) and the steps in words. Once answered it settles into who
//     answered and where the time went (in line, Haiku thinking, tool calls), with the inspector
//     open: a timeline of every model response and tool call, the steps, the run's numbers
//     (turns, tokens, cost), and the runs before it in this browser to compare.
(() => {
  const JOB_URL = /^\/_ia\/jobs\/[a-f0-9]{32}$/;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  // This browser's id for its activity log: every request carries it, and only a request that
  // carries it can read that log back (GET /_ia/activity), which is where the inspector gets a
  // run's tool calls from. Made once and kept; without storage it lasts for this page only.
  const SESSION = (() => {
    try {
      const v = JSON.parse(localStorage.getItem("ia.session.v1"));
      if (typeof v === "string" && /^[a-f0-9]{32}$/.test(v)) return v;
      const s = randomKey();
      localStorage.setItem("ia.session.v1", JSON.stringify(s));
      return s;
    } catch {
      return randomKey();
    }
  })();
  const session = () => SESSION;
  // A 403 from the backend's block: show the page's banner, where it has one (the quiz).
  const blocked = (body) => {
    const b = document.getElementById("blocked");
    if (!b) return;
    document.getElementById("blocked-text").textContent = body?.error || "You've been temporarily blocked.";
    b.hidden = false;
  };
  // What the page's other scripts share (quiz.js adds api, inspector.js itself).
  window.IA = { ...(window.IA ?? {}), session: SESSION };

  // Who answered a request, from the gateway's headers. Null when no model ran (the app's own
  // code, a cache, a reflex).
  function ranOf(res) {
    const model = res.headers.get("x-ia-model");
    if (!model) return null;
    return {
      engine: res.headers.get("x-ia-engine") ?? "claude",
      model,
      ms: Number(res.headers.get("x-ia-ms")) || null,
      turns: Number(res.headers.get("x-ia-turns")) || null,
      handedUp: res.headers.get("x-ia-handed-up") === "1",
    };
  }
  const prettyModel = (m) => {
    const x = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(m ?? "");
    return x ? `Claude ${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : m === "mock" ? "The mock engine" : (m ?? "A model");
  };

  // Whoever wants to follow every request this page sends, as it happens (inspector.js): told
  // when one starts, each time the backend says what the model is doing, and when it is answered.
  const watchers = new Set();
  let requests = 0;
  const tell = (type, detail) => {
    for (const w of watchers) {
      try {
        w(type, detail);
      } catch {
        /* a watcher never gets in a request's way */
      }
    }
  };
  const watch = (fn) => (watchers.add(fn), () => watchers.delete(fn));

  // `opts.model`: run it on this model, one of the site's (GET /_ia/info/models), not on whose
  // turn it is: the inspector's "retry with another model". Sent as ?_ia_model=, which the
  // gateway takes off before the app sees the request.
  async function api(path, opts = {}, onProgress) {
    const id = ++requests;
    const began = Date.now();
    tell("start", { id, method: opts.method ?? "GET", path, body: opts.body, at: began, pin: opts.model ?? null });
    let url = path;
    if (opts.model) {
      const u = new URL(path, location.origin);
      u.searchParams.set("_ia_model", opts.model);
      url = u.pathname + u.search;
    }
    const r = await send(url, opts, (p, job) => {
      tell("progress", { id, progress: p, job });
      onProgress?.(p);
    });
    tell("done", { id, status: r.status, body: r.body, ran: r.ran, via: r.via, job: r.job, ms: Date.now() - began });
    return r;
  }

  async function send(path, opts = {}, onProgress) {
    const headers = { accept: "application/json", "x-ia-session": session(), prefer: "wait=1" };
    // Extra headers for the first request only (the admin page's key): polls never carry them.
    Object.assign(headers, opts.headers ?? {});
    const init = { method: opts.method ?? "GET", headers };
    if (opts.body !== undefined) {
      init.body = JSON.stringify(opts.body);
      headers["content-type"] = "application/json";
      headers["idempotency-key"] = opts.key ?? randomKey();
    }
    const start = Date.now();
    let poll = null, seen = null, failures = 0;
    while (Date.now() - start < 3 * 60_000) {
      let res;
      try {
        res = poll
          ? await fetch(`${poll}?wait=10${seen ? "&seen=" + seen : ""}`, { headers: { accept: "application/json", "x-ia-session": session() }, credentials: "same-origin" })
          : await fetch(path, { ...init, credentials: "same-origin", redirect: "error" });
      } catch {
        res = null;
      }
      if (res) {
        let body = null;
        try {
          body = JSON.parse(await res.text());
        } catch {
          /* an nginx error page or a cut-off body */
        }
        const via = res.headers.get("x-ia-path");
        if (!via && res.status === 202 && body?.status === "pending" && JOB_URL.test(body.poll)) {
          poll = body.poll;
          seen = typeof body.progress?.v === "string" ? body.progress.v : null;
          failures = 0;
          onProgress?.(body.progress ?? { stage: body.state === "running" ? "reading" : "queued", title: body.state === "running" ? "A model is parsing the HTTP request" : "In the accept queue, waiting for a free worker", steps: [] }, poll.slice(-32));
          continue;
        }
        if (via || ![408, 425, 429, 500, 502, 503, 504].includes(res.status)) {
          // The backend is turning this browser away: say so, on a page that has the banner.
          if (via === "blocked") blocked(body);
          const job = res.headers.get("x-ia-job");
          return { status: res.status, body: body ?? {}, ran: ranOf(res), via: via ?? null, headers: res.headers, job: job && /^[a-f0-9]{32}$/.test(job) ? job : null };
        }
      }
      if (++failures > 5) break;
      await sleep(Math.min(15_000, 800 * 2 ** (failures - 1)));
    }
    return { status: 0, body: {}, ran: null, via: null, headers: null, job: null };
  }

  // ---------- the panel ----------
  // The stages a request can go through, in order. "handed_up" only shows once it has happened.
  const RAIL = [
    ["sent", "Sent"],
    ["queued", "Queued"],
    ["reading", "Parsing"],
    ["working", "Handling"],
    ["handed_up", "Forwarded"],
    ["done", "Responded"],
  ];
  const RANK = { sent: 0, queued: 1, retrying: 1, reading: 2, working: 3, saving: 3, handed_up: 4, done: 5 };
  const secs = (ms) => (ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)) + " s";
  // <1 ms, 4 ms, 340 ms, 1.2 s, 14 s
  const dur = (ms) => (ms == null ? "" : ms < 0.5 ? "<1 ms" : ms < 995 ? Math.round(ms) + " ms" : secs(ms));
  const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const num = (n) => (n == null ? "–" : n >= 10_000 ? (n / 1000).toFixed(n >= 100_000 ? 0 : 1) + "k" : n.toLocaleString("en-US"));
  const usd = (c) => (c == null ? "–" : c === 0 ? "$0" : c < 0.0001 ? "<$0.0001" : c < 0.01 ? "$" + c.toFixed(4) : "$" + c.toFixed(3));
  const short = (m) => prettyModel(m).replace(/^Claude /, "");
  // The name the copy uses for a model: "Haiku", "Opus"; another provider's by its own name.
  const nick = (m, engine) => {
    if (!m) return null;
    if (m === "mock") return "The mock engine";
    const x = /^claude-([a-z]+)-/.exec(m);
    const n = x ? x[1][0].toUpperCase() + x[1].slice(1) : prettyModel(m).replace(/^.*\//, "");
    return engine === "mock" ? `${n} (mock)` : n;
  };
  // The one model a run's spans name, or null when it had two (a hand-up) or none.
  const soleModel = (spans) => {
    const ms = new Set((spans ?? []).map((s) => s.model).filter(Boolean));
    return ms.size === 1 ? [...ms][0] : null;
  };

  // What each kind of span is called, and the sentence the inspector says about it.
  const KIND = {
    queue: { label: "In line", legend: "In line" },
    model: { label: "Thinking", legend: "Thinking" },
    calls: { label: "Tool calls", legend: "Tool calls" },
    save: { label: "Saving and checking", legend: "Saving" },
  };

  // The runs this browser has seen answered, newest first, so a run can be compared with the ones
  // before it (and found again after a reload). Small: the spans and numbers, never a response.
  const HISTORY_KEY = "ia.runs.v1";
  const HISTORY_MAX = 12;
  const history = {
    all() {
      try {
        const v = JSON.parse(localStorage.getItem(HISTORY_KEY));
        return Array.isArray(v) ? v.filter((r) => r && Array.isArray(r.spans)) : [];
      } catch {
        return [];
      }
    },
    add(r) {
      try {
        const list = history.all().filter((x) => x.job !== r.job);
        list.unshift(r);
        localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)));
      } catch {
        /* private mode: this page's runs only */
      }
    },
  };

  // Spans as drawn: where each starts and how long it is, an open one (still going) up to now.
  const lenOf = (s, now) => (s.open ? Math.max(0, now - s.at) : s.ms);
  const endOf = (spans, fallback = 0) => spans.reduce((m, s) => Math.max(m, s.at + (s.ms || 0)), fallback);

  // A model span's name: the first one reads the request, the last one (nothing after it but
  // marks) writes the response; the first after a hand-up reads it again from scratch.
  function modelRole(spans, i, engine) {
    const s = spans[i];
    const who = nick(s.model, engine) ?? "The model";
    const role = roleOf(spans, i);
    return role === "at work" ? `${who} at work` : `${who} ${role}`;
  }
  function roleOf(spans, i) {
    const s = spans[i];
    if (s.n == null) return "at work";
    const before = spans.slice(0, i);
    const prevModel = [...before].reverse().find((x) => x.k === "model" || x.k === "calls");
    const upMark = [...before].reverse().find((x) => x.k === "mark" && /^handed up/.test(x.what));
    const freshAfterUp = upMark && !before.slice(before.indexOf(upMark)).some((x) => x.k === "model" || x.k === "calls");
    const last = !spans.slice(i + 1).some((x) => x.k === "model" || x.k === "calls");
    if (s.open) return freshAfterUp ? "reading it from scratch" : !prevModel ? "reading your request" : "thinking";
    if (freshAfterUp) return last ? "read it from scratch and answered" : "reading it from scratch";
    if (!prevModel) return last ? "read your request and answered" : "reading your request";
    return last ? "writing the response" : "thinking";
  }

  // What the inspector says about a span.
  function explain(spans, i, total, d = {}) {
    const s = spans[i];
    const who = nick(s.model ?? d.model, d.engine) ?? "The model";
    const share = s.k === "mark" ? "" : ` · ${pct(s.ms, total)}% of the run`;
    if (s.label) return { head: `${s.label} · ${dur(s.ms)}${share}`, body: s.note ?? "" };
    if (s.k === "queue") {
      const after = spans.slice(0, i).some((x) => x.k === "mark" && /^handed up/.test(x.what));
      return { head: `In line · ${dur(s.ms)}${share}`, body: after ? "Handed up, the request waited for an agent running the stronger model to be free." : "Waiting for a free agent. Agents are started ahead of time, so this is usually short." };
    }
    if (s.k === "model") {
      const role = roleOf(spans, i);
      const body =
        s.n == null
          ? `${who} ran. What it did on the way isn't shown for this run.`
          : role === "reading your request"
            ? `${who} read your HTTP request and the app's instructions, and decided what to look up first. No code chose this; ${who} did.`
            : role === "writing the response" || /answered$/.test(role)
              ? `${who} wrote the HTTP response itself: status, headers and body, as structured output.`
              : /scratch/.test(role)
                ? `${who} read the request again without the first model's conclusions, and decided what to do.`
                : `${who} read what its last tool calls returned and decided what to do next.`;
      return { head: `${modelRole(spans, i, d.engine)} · ${dur(s.ms)}${share}${s.n ? ` · response ${s.n}` : ""}`, body };
    }
    if (s.k === "save") {
      return { head: `Saving and checking · ${dur(s.ms)}${share}`, body: `The platform's own code, not ${who}: it committed what ${who} wrote in one transaction, ran the app's checks on it and recorded the run.` };
    }
    if (s.k === "calls") {
      const refused = s.calls.filter((c) => c.refused ?? c.err).length;
      const failed = s.calls.filter((c) => c.err && c.refused === false).length;
      return {
        head: `${plural(s.calls.length, "tool call")} · ${dur(s.ms)}${share}`,
        body: `${who} asked for ${s.calls.length === 1 ? "this call" : "these calls"} in one go; the tools themselves ran for ${dur(s.exec)}${refused ? `. The platform refused ${plural(refused, "of them", "of them")}: the route's grant doesn't allow ${refused === 1 ? "it" : "them"}` : ""}${failed ? `. ${plural(failed, "call")} returned an error, which ${who} read and worked around` : ""}.`,
      };
    }
    return { head: s.what[0].toUpperCase() + s.what.slice(1), body: `At ${secs(s.at)} into the request.` };
  }
  function explainCall(c, s, d = {}) {
    const where = c.ns ? ` on ${c.ns}` : "";
    const who = nick(s.model ?? d.model, d.engine) ?? "the model";
    return {
      head: `${c.text} · ${dur(c.ms)}`,
      body: `${c.name}${where}, called by ${who}${c.err && c.refused === false ? `. It returned an error (no such row, say), which ${who} read before deciding what to do next` : c.err ? `. The platform refused it: the route's grant doesn't allow that write, so what a talked-round ${who} can change is limited by code, not by ${who}` : `. These tools are ${who}'s entire reach: no shell, no files, no network beyond them`}.`,
    };
  }

  // Ticks for an axis of `total` ms: about four, at round numbers.
  function ticks(total) {
    const steps = [50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10_000, 15_000, 30_000, 60_000];
    const step = steps.find((x) => total / x <= 4.5) ?? 60_000;
    const out = [];
    for (let t = 0; t <= total + 1; t += step) out.push(t);
    return out;
  }

  let panels = 0;

  function create(o = {}) {
    const id = "rs" + ++panels;
    const root = el("div", "rs");
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", "What the backend did with this request");
    const head = el("div", "rs-head");
    const dot = el("span", "rs-dot");
    dot.setAttribute("aria-hidden", "true");
    const title = el("span", "rs-title");
    title.setAttribute("role", "status");
    title.setAttribute("aria-live", "polite");
    const clock = el("span", "rs-clock");
    clock.setAttribute("aria-hidden", "true");
    const more = el("button", "rs-more");
    more.type = "button";
    more.setAttribute("aria-controls", id + "-detail");
    more.hidden = true;
    head.append(dot, title, clock, more);
    const rail = el("ol", "rs-rail");
    rail.setAttribute("aria-hidden", "true");
    // where the time is going: one bar, a segment per span, and what each colour is
    const split = el("div", "rs-split");
    const bar = el("div", "rs-bar");
    const legend = el("div", "rs-legend");
    split.append(bar, legend);
    const steps = el("ol", "rs-steps");
    const foot = el("div", "rs-foot");
    const detail = el("div", "rs-detail");
    detail.id = id + "-detail";
    detail.hidden = true;
    root.append(head, rail, split, steps, foot, detail);
    // Where the page has the inspector (inspector.js), that is where a run is shown: its stages,
    // timeline, steps and numbers. Here it is one line while the request is out (who has it, for
    // how long), gone once it is answered well, and kept for a refusal or a failure, with a link
    // that opens the run in the inspector. The page doesn't say it all twice.
    if (window.IA?.inspector) root.dataset.slim = "1"; // (an attribute: the class list is rewritten as the panel changes state)

    let t0 = 0, timer = null, reached = -1, handedUp = false, stage = "sent", shown = 0, seenModel = null;
    let modelless = false; // answered with no model run: the stops between sent and answered never happened
    let live = false;
    let data = null; // the latest progress, or the finished run
    let recv = 0; // when `data` arrived, to run its open span on from there
    let viewing = null; // an earlier run from history shown in the inspector, or null for this one
    let tab = "timeline";
    let pinned = -1; // the span the inspector holds on, after a click
    let gen = 0; // bumped by sending/clear, so a late fetch for an earlier request is dropped
    // The stages this page saw and when, for a backend that doesn't send its spans: the page's
    // own timeline of the run (waiting, then a model at work) stands in for the backend's.
    let seen = [];
    let seenRaw = null, seenEngine = "claude";
    const refs = []; // drawn pieces whose position follows the clock: { el, s, mode }
    let axis = null, cursor = null, inspect = null;

    // ---- clock ----
    const elapsed = () => (live && data ? (data.elapsed_ms ?? 0) + (Date.now() - recv) : data ? Math.max(data.elapsed_ms ?? 0, endOf(data.spans ?? [])) : t0 ? Date.now() - t0 : 0);
    const tick = () => {
      clock.textContent = live ? secs(t0 ? Date.now() - t0 : 0) : data ? secs(totalOf(data)) : t0 ? secs(Date.now() - t0) : "";
      if (live) layout();
    };
    const totalOf = (d) => (d === data && live ? elapsed() : Math.max(endOf(d.spans ?? []), d.elapsed_ms ?? 0));

    // ---- rail ----
    const drawRail = (current) => {
      rail.replaceChildren(
        ...RAIL.filter(([k]) => k !== "handed_up" || handedUp).map(([k, label]) => {
          const r = RANK[k];
          if (modelless && k !== "sent" && k !== "done") {
            const li = el("li", "rs-stop rs-skip");
            li.append(el("span", "rs-tick"), el("span", "rs-label", label));
            return li;
          }
          const li = el("li", "rs-stop" + (r < RANK[current] || (k === "done" && current === "done") ? " rs-past" : "") + (k === current || (k === "working" && current === "saving") || (k === "queued" && current === "retrying") ? " rs-now" : "") + (k === "handed_up" ? " rs-upstop" : ""));
          li.append(el("span", "rs-tick"), el("span", "rs-label", label));
          return li;
        }),
      );
    };
    let stepLog = []; // the steps as this page showed them, for a run the backend sent none for
    const addStep = (at, text, kind) => {
      stepLog.push({ at_ms: at, text, stage: kind });
      const li = el("li", "rs-step rs-" + kind);
      li.append(el("span", "rs-at", at == null ? "" : secs(at)), el("span", "rs-text", text));
      steps.append(li);
    };
    const setStage = (s, text) => {
      stage = s;
      root.dataset.stage = s;
      reached = Math.max(reached, RANK[s] ?? 0);
      if (text != null) title.textContent = text;
      drawRail(s);
    };

    // ---- the bar ----
    // Highlight span i everywhere it is drawn (the bar, the timeline), and say what it was.
    const highlight = (i, callIdx = -1) => {
      for (const x of root.querySelectorAll(".rs-hl")) x.classList.remove("rs-hl");
      if (i < 0) return say(null);
      // an earlier run's spans are numbered its own way: only its timeline lights up
      for (const x of (viewing ? detail : root).querySelectorAll(`[data-i="${i}"]`)) x.classList.add("rs-hl");
      say(i, callIdx);
    };
    const shownRun = () => viewing ?? data;
    function say(i, callIdx = -1) {
      if (!inspect) return;
      const d = shownRun();
      if (i == null || i < 0 || !d?.spans?.[i]) {
        inspect.replaceChildren(el("span", "rs-hint", "Point at or tab through the timeline to see what each part was. Click to hold it."));
        return;
      }
      const s = d.spans[i];
      const total = totalOf(d);
      const t = callIdx >= 0 && s.k === "calls" ? explainCall(s.calls[callIdx], s, d) : explain(d.spans, i, total, d);
      inspect.replaceChildren(el("b", null, t.head), el("span", null, t.body));
    }

    function drawBar() {
      const d = data;
      const spans = (d?.spans ?? []).map((s, i) => ({ s, i })).filter(({ s }) => s.k !== "mark");
      bar.replaceChildren();
      refs.splice(0, refs.length, ...refs.filter((r) => r.mode !== "bar"));
      split.hidden = !spans.length;
      for (const { s, i } of spans) {
        const seg = el("span", "rs-seg rs-k-" + s.k + (s.k === "calls" && s.calls.some((c) => c.refused ?? c.err) ? " rs-refused" : ""));
        seg.dataset.i = String(i);
        seg.addEventListener("pointerenter", () => highlight(i));
        seg.addEventListener("pointerleave", () => highlight(pinned));
        bar.append(seg);
        refs.push({ el: seg, s, mode: "bar" });
      }
      drawLegend();
    }
    function drawLegend() {
      const d = data;
      if (!d?.spans?.length) return legend.replaceChildren();
      const now = elapsed();
      const sum = { queue: 0, model: 0, calls: 0, save: 0 };
      let calls = 0;
      for (const s of d.spans) if (s.k in sum) (sum[s.k] += lenOf(s, now)), s.k === "calls" && (calls += s.calls.length);
      const total = sum.queue + sum.model + sum.calls + sum.save || 1;
      legend.replaceChildren(
        ...["model", "calls", "queue", "save"]
          .filter((k) => (k === "save" ? sum[k] >= total * 0.01 : sum[k] > 0 || (k === "model" && d.spans.some((s) => s.k === "model"))))
          .map((k) => {
            const item = el("span", "rs-key rs-k-" + k);
            const one = nick(soleModel(d.spans) ?? d.model, d.engine);
            const label = k !== "model" ? KIND[k].legend : d.client ? `${one ?? "Model"} at work` : one ? `${one} thinking` : KIND[k].legend;
            item.append(el("i"), el("span", null, `${label}${k === "calls" && calls ? ` (${calls})` : ""} `), el("b", null, dur(sum[k])), el("span", "rs-pct", ` ${pct(sum[k], total)}%`));
            return item;
          }),
      );
    }

    // ---- the inspector ----
    function drawDetail() {
      const d = shownRun();
      detail.replaceChildren();
      refs.splice(0, refs.length, ...refs.filter((r) => r.mode === "bar"));
      axis = cursor = inspect = null;
      if (!d) return;
      // tabs
      const tabs = el("div", "rs-tabs");
      tabs.setAttribute("role", "tablist");
      const TABS = [
        ["timeline", "Timeline"],
        ["steps", "Steps"],
        ["numbers", "Numbers"],
      ];
      const pane = el("div", "rs-pane");
      pane.setAttribute("role", "tabpanel");
      for (const [k, label] of TABS) {
        const b = el("button", "rs-tab", label);
        b.type = "button";
        b.id = `${id}-tab-${k}`;
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(tab === k));
        b.tabIndex = tab === k ? 0 : -1;
        b.addEventListener("click", () => {
          tab = k;
          drawDetail();
          detail.querySelector(`#${id}-tab-${k}`)?.focus();
        });
        b.addEventListener("keydown", (e) => {
          const i = TABS.findIndex(([x]) => x === k);
          const j = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i + TABS.length - 1) % TABS.length : -1;
          if (j < 0) return;
          e.preventDefault();
          tab = TABS[j][0];
          drawDetail();
          detail.querySelector(`#${id}-tab-${tab}`)?.focus();
        });
        tabs.append(b);
      }
      pane.setAttribute("aria-labelledby", `${id}-tab-${tab}`);
      if (viewing) {
        const back = el("button", "rs-link", "back to this request");
        back.type = "button";
        back.addEventListener("click", () => {
          viewing = null;
          pinned = -1;
          drawDetail();
        });
        const note = el("div", "rs-viewing");
        note.append(el("span", null, `An earlier run · ${viewing.what ? viewing.what + " · " : ""}${ago(viewing.at)}`), back);
        detail.append(note);
      }
      detail.append(tabs, pane);
      if (tab === "timeline") drawTimeline(pane, d);
      else if (tab === "steps") drawSteps(pane, d);
      else drawNumbers(pane, d);
      drawHistory();
      layout();
    }

    const ago = (at) => {
      const s = Math.round((Date.now() - at) / 1000);
      return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86_400 ? `${Math.round(s / 3600)} h ago` : new Date(at).toLocaleDateString();
    };

    // Every span on one time axis, a row each; a burst of tool calls opens into a row per call.
    function drawTimeline(pane, d) {
      const wf = el("div", "rs-wf");
      axis = el("div", "rs-axis");
      axis.setAttribute("aria-hidden", "true");
      const axisRow = el("div", "rs-row rs-axisrow");
      axisRow.append(el("span", "rs-rlabel"), axis);
      const rows = el("ol", "rs-rows");
      rows.setAttribute("aria-label", "Timeline of the run");
      const items = [];
      d.spans.forEach((s, i) => {
        if (s.k === "mark") {
          const li = el("li", "rs-row rs-markrow" + (/^handed up|suspected/.test(s.what) ? " rs-upmark" : /tripwire|failed/.test(s.what) ? " rs-badmark" : ""));
          li.dataset.i = String(i);
          const lab = el("button", "rs-rlabel");
          lab.type = "button";
          lab.append(el("span", "rs-rname", s.what[0].toUpperCase() + s.what.slice(1)), el("span", "rs-rdur", secs(s.at)));
          const track = el("span", "rs-track");
          const pin = el("span", "rs-pin");
          track.append(pin);
          li.append(lab, track);
          refs.push({ el: pin, s, mode: "pin" });
          items.push({ btn: lab, i });
          rows.append(li);
          return;
        }
        const li = el("li", "rs-row rs-k-" + s.k + (s.open ? " rs-open" : ""));
        li.dataset.i = String(i);
        const lab = el("button", "rs-rlabel");
        lab.type = "button";
        const name = s.label ? s.label : s.k === "model" ? modelRole(d.spans, i, d.engine) : s.k === "calls" ? plural(s.calls.length, "tool call") : KIND[s.k].label;
        const durEl = el("span", "rs-rdur", s.open ? "…" : dur(s.ms));
        lab.append(el("span", "rs-swatch"), el("span", "rs-rname", name), durEl);
        if (s.k === "model" && s.model && (d.spans.some((x) => x.model && x.model !== s.model))) lab.title = prettyModel(s.model);
        const track = el("span", "rs-track");
        const b = el("span", "rs-bar1");
        track.append(b);
        li.append(lab, track);
        refs.push({ el: b, s, mode: "row", dur: s.open ? durEl : null });
        items.push({ btn: lab, i });
        rows.append(li);
        if (s.k === "calls") {
          s.calls.forEach((c, ci) => {
            const cl = el("li", "rs-row rs-call" + (c.err && c.refused !== false ? " rs-err" : c.err ? " rs-failed" : ""));
            cl.dataset.i = String(i);
            const cb = el("button", "rs-rlabel");
            cb.type = "button";
            cb.append(el("span", "rs-rname", c.text), el("span", "rs-rdur", dur(c.ms)));
            const ct = el("span", "rs-track");
            const cbar = el("span", "rs-bar1");
            ct.append(cbar);
            cl.append(cb, ct);
            refs.push({ el: cbar, s: { at: c.at, ms: Math.max(c.ms, 0) }, mode: "row" });
            items.push({ btn: cb, i, ci });
            rows.append(cl);
          });
        }
      });
      for (const [n, it] of items.entries()) {
        it.btn.addEventListener("pointerenter", () => highlight(it.i, it.ci ?? -1));
        it.btn.addEventListener("pointerleave", () => highlight(pinned));
        it.btn.addEventListener("focus", () => highlight(it.i, it.ci ?? -1));
        it.btn.addEventListener("blur", () => highlight(pinned));
        it.btn.addEventListener("click", () => {
          pinned = pinned === it.i ? -1 : it.i;
          rows.querySelectorAll(".rs-pinned").forEach((x) => x.classList.remove("rs-pinned"));
          if (pinned >= 0) it.btn.parentElement.classList.add("rs-pinned");
          highlight(pinned >= 0 ? it.i : -1, it.ci ?? -1);
        });
        it.btn.addEventListener("keydown", (e) => {
          const j = e.key === "ArrowDown" ? n + 1 : e.key === "ArrowUp" ? n - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
          if (j == null || !items[j]) return;
          e.preventDefault();
          items[j].btn.focus();
        });
      }
      cursor = el("div", "rs-cursor");
      cursor.hidden = true;
      cursor.setAttribute("aria-hidden", "true");
      wf.append(axisRow, rows, cursor);
      // a line that follows the pointer across the timeline, with the time under it
      wf.addEventListener("pointermove", (e) => {
        const r = axis.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right) return (cursor.hidden = true);
        const w = wf.getBoundingClientRect();
        cursor.hidden = false;
        cursor.style.left = e.clientX - w.left + "px";
        cursor.dataset.t = secs(((e.clientX - r.left) / r.width) * totalOf(d));
      });
      wf.addEventListener("pointerleave", () => (cursor.hidden = true));
      inspect = el("div", "rs-inspect");
      inspect.setAttribute("aria-live", "polite");
      pane.append(wf, inspect);
      say(pinned);
      pane.append(contrast(d));
    }

    // What this is not: the sentence that says how this answer came about, against a coded one.
    function contrast(d) {
      const t = d.time ?? {};
      const total = totalOf(d);
      const p = el("p", "rs-contrast");
      const who = nick(d.model, d.engine) ?? "A model";
      if (d.client) {
        p.append(
          el("b", null, live && d === data ? "No code path is deciding this. " : "No code path decided this. "),
          `${who} ${live && d === data ? "is reading" : "read"} your HTTP request and ${live && d === data ? "will write" : "wrote"} the response itself. This backend doesn't report ${d.model ? who + "'s" : "the model's"} steps, so this timeline is only what the page saw${t.queue_ms ? `: ${dur(t.queue_ms)} in line, ${dur(t.model_ms)} with ${d.model ? who : "a model"}` : ""}.`,
        );
        return p;
      }
      if (!t.responses && !t.calls) {
        p.textContent = `${who} ${live && d === data ? "is running" : "ran"} for this request. What it does on the way isn't shown for this run.`;
        return p;
      }
      if (live && d === data) {
        p.append(el("b", null, "No code path is deciding this. "), `${who} is choosing its own tool calls as it goes${t.calls ? `: ${plural(t.calls, "so far", "so far")}` : ""}, and will write the response itself.`);
        return p;
      }
      p.append(
        el("b", null, "No code path decided this. "),
        `A coded backend runs the same function for every request, in milliseconds. Here ${who} read the request, chose ${t.calls ? plural(t.calls, "tool call") : "no tool calls"} of its own over ${plural(t.responses, "response")}, and wrote the response itself. ${pct(t.model_ms, total)}% of the ${secs(total)} was ${soleModel(d.spans) ? nick(soleModel(d.spans), d.engine) : "the models"} thinking${t.calls ? `; the tools themselves ran for ${dur(t.exec_ms)}` : ""}.`,
      );
      return p;
    }

    function drawSteps(pane, d) {
      const list = el("ol", "rs-alls");
      const all = d.steps ?? [];
      if (!all.length) list.append(el("li", "rs-empty", "No steps to show for this run."));
      for (const s of all) {
        const li = el("li", "rs-step rs-" + s.stage);
        li.append(el("span", "rs-at", s.at_ms == null ? "" : secs(s.at_ms)), el("span", "rs-text", s.text));
        list.append(li);
      }
      if (d.status) {
        const li = el("li", "rs-step rs-answer");
        li.append(el("span", "rs-at", secs(totalOf(d))), el("span", "rs-text", `Answered HTTP ${d.status}`));
        list.append(li);
      }
      pane.append(list);
    }

    function drawNumbers(pane, d) {
      const t = d.time ?? {};
      const total = totalOf(d);
      const grid = el("dl", "rs-nums");
      const tile = (k, v, sub, cls = "") => {
        const box = el("div", "rs-num " + cls);
        box.append(el("dt", null, k), el("dd", null, v));
        if (sub) box.append(el("dd", "rs-sub", sub));
        grid.append(box);
      };
      tile("Total", secs(total), d.status ? `answered HTTP ${d.status}` : live && d === data ? "so far" : "");
      tile("Thinking", dur(t.model_ms), `${pct(t.model_ms, total)}% · ${plural(t.responses ?? 0, "response")}`, "rs-k-model");
      tile("Tool calls", String(t.calls ?? 0), t.calls ? `${dur(t.tools_ms)} · tools ran ${dur(t.exec_ms)}${t.refused ? ` · ${t.refused} refused` : ""}` : "none", "rs-k-calls");
      tile("In line", dur(t.queue_ms), d.warm == null ? "" : d.warm ? "a warm agent, started ahead" : "a cold start", "rs-k-queue");
      if (d.turns != null) tile("Turns", String(d.turns), "model round trips");
      if (d.input_tokens != null && !(d.engine === "mock" && !d.input_tokens && !d.output_tokens)) tile("Tokens", `${num((d.input_tokens ?? 0) + (d.cache_read_tokens ?? 0))} in`, `${num(d.output_tokens)} out · ${num(d.cache_read_tokens)} from the prompt cache`);
      if (d.cost_usd != null) tile("Model cost", usd(d.cost_usd), d.engine === "mock" ? "as the mock engine reports it" : "this request, at API prices");
      tile("Model", d.model ? short(d.model) + (d.engine === "mock" ? " (mock)" : "") : "–", d.handed_up ? "handed up by a smaller model" : "");
      pane.append(grid);
      if (d.cost_usd == null && d.status) pane.append(el("p", "rs-contrast", "This run's size and cost aren't shown here."));
    }

    // The runs before this one, in this browser: each a bar to the same scale, to compare.
    function drawHistory() {
      const list = history.all();
      if (list.length < 2 && !viewing) return;
      const box = el("div", "rs-hist");
      box.append(el("span", "rs-histlabel", "Your recent runs"));
      const row = el("ol", "rs-histrow");
      const max = Math.max(...list.map((r) => endOf(r.spans, 1)));
      const current = viewing?.job ?? data?.job;
      for (const r of list) {
        const li = el("li");
        const b = el("button", "rs-histbtn" + (r.job === current ? " rs-cur" : ""));
        b.type = "button";
        const total = endOf(r.spans, 1);
        b.setAttribute("aria-label", `${r.title}, ${secs(total)}, ${ago(r.at)}`);
        b.title = `${r.title} · ${ago(r.at)}`;
        const mini = el("span", "rs-mini");
        mini.style.width = Math.max(8, (total / max) * 100) + "%";
        for (const s of r.spans) {
          if (s.k === "mark" || !(s.ms > 0)) continue;
          const seg = el("span", "rs-k-" + s.k);
          seg.style.flexGrow = String(s.ms);
          mini.append(seg);
        }
        b.append(mini, el("span", "rs-histt", secs(total)));
        b.addEventListener("click", () => {
          viewing = r.job === data?.job ? null : r;
          pinned = -1;
          drawDetail();
          detail.querySelector(".rs-histbtn.rs-cur")?.focus();
        });
        li.append(b);
        row.append(li);
      }
      box.append(row);
      detail.append(box);
    }

    // Positions follow the clock while the run goes on: the bar's segments, the timeline's bars,
    // marks and axis, all as shares of the time so far.
    function layout() {
      const now = elapsed();
      const dShown = shownRun();
      const totalShown = dShown ? (dShown === data ? (live ? now : totalOf(data)) : totalOf(dShown)) : 0;
      const totalBar = live ? now : data ? totalOf(data) : 0;
      for (const r of refs) {
        if (r.mode === "bar") {
          r.el.style.flexGrow = String(Math.max(lenOf(r.s, now), totalBar * 0.004));
          continue;
        }
        const total = Math.max(totalShown, 1);
        const len = r.s.open ? lenOf(r.s, now) : r.s.ms;
        r.el.style.left = (r.s.at / total) * 100 + "%";
        if (r.mode === "row") r.el.style.width = `max(2px, ${(len / total) * 100}%)`;
        if (r.dur) r.dur.textContent = dur(len) + "…";
      }
      if (axis) {
        const total = Math.max(totalShown, 1);
        axis.replaceChildren(
          ...ticks(total).map((t) => {
            const x = el("span", "rs-tickmark", t === 0 ? "0" : t < 1000 ? t + " ms" : t / 1000 + " s");
            x.style.left = (t / total) * 100 + "%";
            return x;
          }),
        );
      }
      if (live) drawLegend();
    }

    // The page's own timeline: a span per run of stages it saw, a model's while it read or worked.
    function observed(end, open, modelRan) {
      // The time before the backend's first reply belongs to whatever that reply said it was
      // doing (it holds a request up to a second before replying): in line, or a model at work.
      const KIND_OF = { queued: "queue", retrying: "queue", handed_up: "queue", reading: "model", working: "model", saving: "model" };
      const who = nick(seenRaw, seenEngine) ?? "A model";
      const spans = [];
      for (const [i, x] of seen.entries()) {
        const until = seen[i + 1]?.at ?? end;
        const k = KIND_OF[x.stage] ?? (x.stage === "sent" && seen[1] ? (KIND_OF[seen[1].stage] ?? "model") : modelRan ? "model" : "queue");
        const last = spans.at(-1);
        if (last && last.k === k) {
          last.ms = until - last.at;
          continue;
        }
        const up = x.stage === "handed_up";
        spans.push({
          k,
          at: x.at,
          ms: Math.max(0, until - x.at),
          label: k === "model" ? `${who} at work` : up ? "Handed up, waiting" : "In line",
          note:
            k === "model"
              ? `${who} had the request: reading it, calling tools and writing the response. This backend doesn't report those steps one by one, so this is only what the page saw.`
              : up
                ? "The first model suspected a trick and handed the request up; it waited for a stronger one."
                : "In the accept queue, waiting for a free worker, as the backend reported it.",
          client: true,
        });
      }
      if (open && spans.length) spans.at(-1).open = true;
      const time = { queue_ms: 0, model_ms: 0, save_ms: 0, tools_ms: 0, exec_ms: 0, responses: 0, calls: 0, refused: 0 };
      for (const x of spans) x.k === "queue" ? (time.queue_ms += x.ms) : ((time.model_ms += x.ms), time.responses++);
      return { client: true, spans, time, elapsed_ms: end, model: seenRaw, engine: seenEngine, steps: stepLog.filter((x) => x.stage !== "answer") };
    }

    // ---- open and closed ----
    const setOpen = (open) => {
      root.classList.toggle("rs-open", open);
      detail.hidden = !open;
      more.setAttribute("aria-expanded", String(open));
      more.textContent = open ? "Hide" : "Inspect";
      more.title = open ? "Hide the run" : "See where the time went: every model response and tool call";
      if (open) drawDetail();
    };
    more.addEventListener("click", () => setOpen(detail.hidden));
    split.addEventListener("click", () => {
      if (!more.hidden && detail.hidden) setOpen(true);
    });

    // Take in a progress or a finished run.
    function take(d) {
      if (!d) return;
      const wasViewing = !!viewing;
      data = d;
      recv = Date.now();
      more.hidden = !(d.spans?.length);
      drawBar();
      if (!detail.hidden && !wasViewing) drawDetail();
      layout();
    }

    const api = {
      el: root,
      sending() {
        gen++;
        t0 = Date.now();
        live = true;
        handedUp = false;
        modelless = false;
        reached = -1;
        seenModel = null;
        seenRaw = null;
        seen = [{ stage: "sent", at: 0 }];
        stepLog = [];
        shown = 0;
        data = null;
        viewing = null;
        pinned = -1;
        steps.replaceChildren();
        foot.replaceChildren();
        bar.replaceChildren();
        legend.replaceChildren();
        refs.length = 0;
        split.hidden = true;
        more.hidden = true;
        detail.replaceChildren();
        root.className = "rs rs-live";
        setOpen(false);
        setStage("sent", `Writing the HTTP request to ${o.what || "the backend"}…`);
        addStep(0, "Request sent: waiting for the backend to accept it", "sent");
        clearInterval(timer);
        timer = setInterval(tick, 100);
        tick();
      },
      progress(p) {
        if (!p) return;
        if (p.model) seenModel = nick(p.model, p.engine);
        if (p.model) (seenRaw = p.model), (seenEngine = p.engine ?? "claude");
        if (t0 && p.stage && seen.at(-1)?.stage !== p.stage) {
          seen.push({ stage: p.stage, at: Date.now() - t0 });
          // a backend that sends no steps: each new stage is one, in its own words
          if (!Array.isArray(p.spans) && !p.steps?.length && p.title) addStep(Date.now() - t0, p.title, "start");
        }
        if (p.stage === "handed_up" || p.steps?.some((s) => s.stage === "handed_up")) handedUp = true;
        setStage(p.stage ?? "reading", p.title ?? "");
        root.classList.toggle("rs-up", handedUp);
        // Steps only ever grow on the page: a run whose steps are hidden partway doesn't take
        // back what was shown.
        const list = p.steps ?? [];
        for (const s of list.slice(Math.min(shown, list.length))) addStep(s.at_ms, s.text, s.stage);
        shown = Math.max(shown, list.length);
        if (Array.isArray(p.spans)) take(p);
        else if (t0 && (!data || data.client)) take(observed(Date.now() - t0, true, false));
      },
      // { status, ran, via, job, verdict: "ok" | "no" | "warn", text }
      done(r) {
        clearInterval(timer);
        const mine = gen;
        const elapsedMs = t0 ? Date.now() - t0 : null;
        live = false;
        const verdict = r.verdict ?? (r.status >= 200 && r.status < 400 ? "ok" : "no");
        if (r.ran?.handedUp) handedUp = true;
        const modelRan = !!r.ran || r.via === "agent" || r.via === "coalesced" || reached > 0;
        modelless = !modelRan;
        root.className = "rs rs-settled rs-" + verdict + (handedUp || r.ran?.handedUp ? " rs-up" : "") + (modelless ? " rs-modelless" : "");
        setStage("done", r.text ?? "");
        const who = api.who(r.ran);
        const line =
          r.via === "reflex"
            ? "Refused by a reflex in under a millisecond. No model ran."
            : r.via === "blocked"
              ? "This browser is blocked for a while. No model ran."
              : r.via === "budget"
                ? "Out of model budget for now. No model ran."
                : r.via === "cache"
                  ? "From cache: a model wrote this answer earlier."
                  : r.via === "handler"
                    ? "Answered by code a model wrote and a person approved."
                  : who || modelRan
                    ? `${who ?? seenModel ?? "A model"} wrote the HTTP response`
                    : null;
        if (line) addStep(elapsedMs, line, "answer");
        // A backend that sent no spans: the page's own timeline of the run, closed at the answer.
        if (modelRan && elapsedMs != null && (!data || data.client)) data = { ...observed(elapsedMs, false, true), status: r.status || null, job: r.job ?? "page-" + t0, what: o.what ?? "", at: Date.now() };
        else if (data) data = { ...data, elapsed_ms: elapsedMs ?? data.elapsed_ms, spans: (data.spans ?? []).map((s) => (s.open ? { ...s, open: false, ms: Math.max(0, (elapsedMs ?? 0) - s.at) } : s)) };
        clock.textContent = elapsedMs != null ? secs(elapsedMs) : "";
        const meta = el("span", "rs-meta", [r.status ? `HTTP ${r.status}` : null, data?.time?.calls ? plural(data.time.calls, "tool call") : null].filter(Boolean).join(" · "));
        foot.replaceChildren(meta);
        if (modelless && line) foot.append(el("span", "rs-why", line));
        if (window.IA?.inspector && r.ran) {
          const b = el("button", "rs-link", "full trace");
          b.type = "button";
          b.title = "Open this run in the inspector";
          const job = r.job;
          b.addEventListener("click", () => window.IA.inspector.open(job));
          foot.append(b);
        }
        if (data?.spans?.length) take(data);
        if (data?.spans?.length) setOpen(true);
        if (data?.client && data.spans.length) history.add({ ...data, title: title.textContent });
        // The whole run, now that it has answered: every span and step, its size and its cost.
        if (r.job && r.ran) {
          fetch(`/_ia/jobs/${r.job}/run`, { headers: { accept: "application/json", "x-ia-session": session() }, credentials: "same-origin" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null)
            .then((run) => {
              if (mine !== gen || !run || !Array.isArray(run.spans)) return;
              const full = { ...run, job: r.job, what: o.what ?? "", at: Date.now() };
              take(full);
              clock.textContent = secs(totalOf(full));
              const t = full.time ?? {};
              meta.textContent = [r.status ? `HTTP ${r.status}` : null, t.calls ? plural(t.calls, "tool call") : null, full.cost_usd != null && full.engine !== "mock" ? usd(full.cost_usd) : null].filter(Boolean).join(" · ");
              history.add({ job: r.job, at: full.at, what: full.what, title: title.textContent, model: full.model, engine: full.engine, status: full.status, spans: full.spans, time: full.time, steps: (full.steps ?? []).slice(-30), turns: full.turns, input_tokens: full.input_tokens, output_tokens: full.output_tokens, cache_read_tokens: full.cache_read_tokens, cost_usd: full.cost_usd, warm: full.warm, handed_up: full.handed_up, elapsed_ms: full.elapsed_ms, run_ms: full.run_ms });
              setOpen(true);
            });
        }
      },
      fail(text) {
        clearInterval(timer);
        live = false;
        tick();
        root.className = "rs rs-settled rs-warn";
        setStage(stage, text);
      },
      clear() {
        gen++;
        clearInterval(timer);
        t0 = 0;
        live = false;
        data = null;
        viewing = null;
        pinned = -1;
        refs.length = 0;
        root.className = "rs";
        steps.replaceChildren();
        foot.replaceChildren();
        bar.replaceChildren();
        legend.replaceChildren();
        detail.replaceChildren();
        detail.hidden = true;
        more.hidden = true;
        root.classList.remove("rs-open");
        title.textContent = clock.textContent = "";
      },
      get stage() {
        return stage;
      },
      // The model that answered: from the response's headers, or (the mock engine stands in for
      // whichever model a real run would get) the one the progress named.
      who(ran) {
        if (!ran) return null;
        return ran.engine === "mock" ? (seenModel ?? "The mock engine") : nick(ran.model);
      },
    };
    return api;
  }

  window.IAStatus = { api, create, prettyModel, ranOf, watch, session };
})();
