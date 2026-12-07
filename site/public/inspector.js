"use strict";
// The inspector: a panel docked to the bottom edge of the page, like a browser's web inspector,
// that follows every request this page sends to the backend while it is out. Every request is
// read and answered by a model, which takes seconds, so this is where the wait goes: who has the
// request, each response the model gave, each tool it called (with what it asked for and what
// came back), what was saved, and what it answered. It minimizes to a one-line bar that still
// says what the backend is doing.
//
// It listens to status.js (window.IAStatus.watch): a request starting, each progress report the
// gateway sends while a model works (src/progress.ts), and the answer. Once a run has answered,
// it fetches the whole of it: where the time went and the run's size (GET /_ia/jobs/<id>/run),
// and the tool calls' arguments and results from this browser's own activity log
// (GET /_ia/activity), which only the visitor who sent the request can read.
//
// The page's Content-Security-Policy allows no inline styles: sizes are set through the CSSOM.
(() => {
  const S = window.IAStatus;
  if (!S?.watch) return;

  const MAX = 60; // requests kept
  const MIN_H = 140, BAR_H = 34;
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const dur = (ms) => (ms == null ? "" : ms < 0.5 ? "<1 ms" : ms < 995 ? Math.round(ms) + " ms" : ms < 10_000 ? (ms / 1000).toFixed(1) + " s" : Math.round(ms / 1000) + " s");
  const num = (n) => (n == null ? "–" : n.toLocaleString("en-US"));
  const usd = (c) => (c == null ? null : c === 0 ? "$0" : c < 0.0001 ? "<$0.0001" : c < 0.01 ? "$" + c.toFixed(4) : "$" + c.toFixed(3));
  const nick = (m, engine) => {
    if (!m) return null;
    if (m === "mock") return "Mock engine";
    const x = /(?:^|[./])claude-([a-z]+)-/.exec(m);
    const n = x ? x[1][0].toUpperCase() + x[1].slice(1) : m.replace(/^.*\//, "");
    return engine === "mock" ? `${n} (mock)` : n;
  };
  const pretty = (v) => {
    if (v == null || v === "") return "";
    let x = v;
    if (typeof v === "string") {
      try {
        x = JSON.parse(v);
      } catch {
        return v;
      }
    }
    try {
      return JSON.stringify(x, null, 2);
    } catch {
      return String(v);
    }
  };
  // What the page sent, as the backend keeps it: a password never gets as far as the model.
  const SECRET = /pass(word|wd|phrase)?$|secret|token/i;
  const redact = (body) => (body && typeof body === "object" && !Array.isArray(body) ? Object.fromEntries(Object.entries(body).map(([k, v]) => [k, SECRET.test(k) ? "[sealed: the model never sees it]" : v])) : body);

  const VIA = {
    cache: ["cache", "No run: a model wrote this answer earlier, and nothing it read has changed since. The gateway sent it again."],
    reflex: ["reflex", "No run: a model turned a request like this down before and taught the gateway to refuse the next one itself."],
    blocked: ["blocked", "No run: a model blocked this browser earlier, and the gateway is turning it away."],
    budget: ["budget", "No run: the site, this browser or this address has used its share of model time for now."],
    desk: ["limit", "No run: this browser has written to the support desk as often as an hour allows."],
    handler: ["handler", "No run: answered by code a model wrote and a person approved."],
    coalesced: ["joined", "Joined an identical request already with a model: one run answered both."],
  };
  const TOOL = {
    db_query: "query the database",
    db_get: "read a row",
    db_rows: "put a query's rows into the response",
    db_insert: "insert a row",
    db_update: "update a row",
    db_delete: "delete a row",
    db_increment: "add to a counter",
    db_match_sealed: "which rows hold this visitor's sealed value",
    check_password: "is the sealed password this account's",
    start_session: "log this visitor in",
    end_session: "log this visitor out",
    restrict_client: "turn this visitor away for a while",
    learn_reflex: "teach the gateway to refuse this next time",
    hand_up: "hand the request to a stronger model",
    mark_copier: "mark this visitor as copying",
    triage_ticket: "file the ticket",
    lift_restriction: "lift a block",
    escalate: "tell the site's owner",
    traffic_stats: "look at visitor traffic",
    http_fetch: "call another service",
  };

  // ---------- state ----------
  const reqs = []; // newest last
  let selected = null; // a request's id; null follows the newest
  let tab = "trace";
  const open = new Set(); // expanded tool calls: "<request id>:<n>"
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem("ia.inspector.v1")) ?? {};
    } catch {
      return {};
    }
  })();
  let minimized = typeof saved.min === "boolean" ? saved.min : window.innerWidth < 760;
  let height = Number(saved.h) > 0 ? Number(saved.h) : 300;
  const persist = () => {
    try {
      localStorage.setItem("ia.inspector.v1", JSON.stringify({ min: minimized, h: height }));
    } catch {
      /* private mode: it still works for this page */
    }
  };

  // ---------- the frame ----------
  const root = el("section", "insp");
  root.setAttribute("aria-label", "Inspector: what the backend is doing with this page's requests");
  const grip = el("div", "insp-grip");
  grip.setAttribute("aria-hidden", "true");
  const bar = el("div", "insp-bar");
  const toggle = el("button", "insp-toggle");
  toggle.type = "button";
  const chev = el("span", "insp-chev");
  chev.setAttribute("aria-hidden", "true");
  toggle.append(chev, el("span", "insp-name", "Inspector"));
  const live = el("button", "insp-live");
  live.type = "button";
  const liveDot = el("span", "insp-dot");
  liveDot.setAttribute("aria-hidden", "true");
  const liveText = el("span", "insp-live-text");
  const liveClock = el("span", "insp-clock");
  live.append(liveDot, liveText, liveClock);
  const count = el("span", "insp-count");
  const clear = el("button", "insp-clear", "Clear");
  clear.type = "button";
  bar.append(toggle, live, count, clear);
  const body = el("div", "insp-body");
  const list = el("ol", "insp-list");
  list.setAttribute("aria-label", "Requests");
  const detail = el("div", "insp-detail");
  body.append(list, detail);
  root.append(grip, bar, body);

  function layout() {
    const max = Math.max(MIN_H, window.innerHeight - 90);
    height = Math.min(Math.max(height, MIN_H), max);
    const h = minimized ? BAR_H : height;
    root.classList.toggle("insp-min", minimized);
    root.style.height = h + "px";
    document.body.style.paddingBottom = h + "px";
    document.documentElement.style.setProperty("--insp-h", h + "px"); // the Activity drawer stops above it (app.css)
    toggle.setAttribute("aria-expanded", String(!minimized));
    toggle.title = minimized ? "Open the inspector" : "Minimize the inspector";
    body.hidden = minimized;
    clear.hidden = minimized;
  }
  const setMin = (v) => {
    minimized = v;
    persist();
    layout();
    render();
  };
  toggle.addEventListener("click", () => setMin(!minimized));
  live.addEventListener("click", () => {
    const busy = reqs.findLast((r) => r.state === "pending");
    if (busy) selected = busy.id;
    if (minimized) setMin(false);
    else render();
  });
  clear.addEventListener("click", () => {
    for (let i = reqs.length - 1; i >= 0; i--) if (reqs[i].state !== "pending") reqs.splice(i, 1);
    selected = null;
    open.clear();
    render();
  });
  // Drag the top edge to resize.
  grip.addEventListener("pointerdown", (e) => {
    if (minimized) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const startY = e.clientY, startH = height;
    const move = (m) => {
      height = startH + (startY - m.clientY);
      layout();
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      persist();
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  window.addEventListener("resize", layout);

  // ---------- what a request is, in words ----------
  const current = () => reqs.find((r) => r.id === selected) ?? reqs[reqs.length - 1] ?? null;
  const elapsed = (r) => (r.state === "pending" ? Date.now() - r.at : r.ms);
  const who = (r) => {
    const p = r.run ?? r.progress;
    return nick(p?.model, p?.engine) ?? (r.ran ? nick(r.ran.model, r.ran.engine) : null);
  };
  function headline(r) {
    if (r.state === "pending") return r.progress?.title ?? "Sent: waiting for the backend";
    if (r.status === 0) return "No answer: the backend couldn't be reached";
    const via = VIA[r.via];
    if (via && r.via !== "coalesced") return via[1];
    const name = who(r);
    return name ? `${name} read the request and wrote this response` : "Answered";
  }
  const tone = (r) => (r.state === "pending" ? "live" : r.status === 0 || r.status >= 500 ? "bad" : r.status >= 400 ? "no" : "ok");

  // ---------- rendering ----------
  let queued = false;
  const render = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      paint();
    });
  };

  function paintBar() {
    const busy = reqs.filter((r) => r.state === "pending");
    const r = busy[busy.length - 1] ?? reqs[reqs.length - 1] ?? null;
    root.classList.toggle("insp-busy", busy.length > 0);
    if (!r) {
      liveText.textContent = "Every request this page sends is read and answered by a model. They show up here as it works.";
      liveClock.textContent = "";
    } else if (r.state === "pending") {
      liveText.textContent = `${r.method} ${r.path} · ${headline(r)}${busy.length > 1 ? ` · and ${busy.length - 1} more` : ""}`;
      liveClock.textContent = dur(elapsed(r));
    } else {
      liveText.textContent = `${r.method} ${r.path} · ${r.status || "no answer"} · ${VIA[r.via]?.[0] ?? who(r) ?? "answered"}`;
      liveClock.textContent = dur(r.ms);
    }
    count.textContent = reqs.length ? `${reqs.length} request${reqs.length === 1 ? "" : "s"}` : "";
  }

  function paintList(cur) {
    list.replaceChildren(
      ...reqs.map((r) => {
        const li = el("li");
        const b = el("button", `insp-req insp-${tone(r)}${cur && r.id === cur.id ? " insp-sel" : ""}`);
        b.type = "button";
        const dot = el("span", "insp-dot");
        dot.setAttribute("aria-hidden", "true");
        b.append(dot, el("span", "insp-m", r.method), el("span", "insp-p", r.path), el("span", "insp-s", r.state === "pending" ? (r.progress?.stage ?? "sent").replace("_", " ") : String(r.status || "–")), el("span", "insp-t", dur(elapsed(r))));
        b.addEventListener("click", () => {
          selected = r.id;
          render();
        });
        li.append(b);
        return li;
      }),
    );
  }

  // The run as rows on one timeline: in line, each model response, each tool call, what was
  // saved. From the spans the backend reports (live, or the finished run's), with the tool
  // calls' arguments and results and the model's own notes from the activity log once it is in.
  function rowsOf(r) {
    const p = r.run ?? r.progress;
    const spans = p?.spans ?? [];
    const tools = (r.trace ?? []).filter((s) => s.kind === "tool");
    const name = who(r) ?? "The model";
    const rows = [];
    let n = 0;
    for (const s of spans) {
      if (s.k === "queue") rows.push({ k: "queue", at: s.at, ms: s.ms, label: "In line", text: s.open ? "waiting for a free agent" : "waited for a free agent", open: s.open });
      else if (s.k === "model") rows.push({ k: "model", at: s.at, ms: s.ms, label: `${nick(s.model, p.engine) ?? name} thinking`, text: s.open ? "reading, deciding what to do next" : "", open: s.open });
      else if (s.k === "save") rows.push({ k: "save", at: s.at, ms: s.ms, label: "Platform", text: "saved the writes in one transaction and ran the app's checks on them", open: s.open });
      else if (s.k === "mark") rows.push({ k: "mark", at: s.at, ms: 0, label: "", text: s.what });
      else if (s.k === "calls") {
        for (const c of s.calls) {
          const t = tools[n];
          rows.push({ k: "tool", n, at: c.at, ms: c.ms, label: c.name, text: c.text ?? TOOL[c.name] ?? "", err: c.err, refused: c.refused, args: t && t.name === c.name ? t.args : null, result: t && t.name === c.name ? t.result : null });
          n++;
        }
      }
    }
    if (r.trace && r.created) {
      for (const s of r.trace) if (s.kind === "note" && s.text) rows.push({ k: "note", at: s.at - r.created, ms: 0, label: `${name} wrote`, text: s.text });
      rows.sort((a, b) => a.at - b.at);
    }
    return rows;
  }

  function traceView(r) {
    const box = el("div", "insp-trace");
    const via = VIA[r.via];
    if (r.state !== "pending" && (r.status === 0 || (via && r.via !== "coalesced"))) {
      box.append(el("p", "insp-none", headline(r)));
      return box;
    }
    const rows = rowsOf(r);
    if (!rows.length) {
      box.append(el("p", "insp-none", r.state === "pending" ? "Sent. Nothing back from the backend yet." : r.loading ? "Fetching the run…" : "Answered at once; the run's steps weren't kept for this request."));
      return box;
    }
    const total = Math.max(1, r.state === "pending" ? Date.now() - r.at : (r.run?.elapsed_ms ?? r.ms ?? 1), ...rows.map((x) => x.at + x.ms));
    for (const x of rows) {
      const key = `${r.id}:${x.n}`;
      const can = x.k === "tool" && (x.args != null || x.result != null);
      const row = el(can ? "button" : "div", `insp-row insp-k-${x.k}${x.err ? " insp-err" : ""}${x.open ? " insp-open" : ""}`);
      if (can) {
        row.type = "button";
        row.setAttribute("aria-expanded", String(open.has(key)));
        row.addEventListener("click", () => {
          open.has(key) ? open.delete(key) : open.add(key);
          render();
        });
      }
      const lane = el("span", "insp-lane");
      const fill = el("span", "insp-fill");
      fill.style.left = Math.min(99, (x.at / total) * 100) + "%";
      fill.style.width = Math.max(0.6, Math.min(100 - (x.at / total) * 100, (x.ms / total) * 100)) + "%";
      lane.append(fill);
      row.append(
        el("span", "insp-at", "+" + dur(Math.max(0, x.at))),
        el("span", "insp-label", x.label + (can ? (open.has(key) ? " ▾" : " ▸") : "")),
        el("span", "insp-text", x.refused ? `refused by the platform: ${x.text}` : x.err ? `failed: ${x.text}` : x.text),
        lane,
        el("span", "insp-ms", x.k === "mark" || x.k === "note" ? "" : dur(x.ms) + (x.open ? "…" : "")),
      );
      box.append(row);
      if (can && open.has(key)) {
        const io = el("div", "insp-io");
        io.append(el("span", "insp-io-h", "asked"), el("pre", "", pretty(x.args) || "{}"), el("span", "insp-io-h", x.err ? "error" : "got back"), el("pre", x.err ? "insp-pre-err" : "", pretty(x.result) || "(nothing)"));
        box.append(io);
      }
    }
    if (r.state !== "pending" && !r.trace && r.job && !r.loading) box.append(el("p", "insp-hint", "What each tool was asked and what it returned is only kept for requests sent from the quiz page, where this browser has an activity log."));
    return box;
  }

  function paintDetail(r) {
    detail.replaceChildren();
    if (!r) {
      detail.append(el("p", "insp-none", "Nothing sent yet. Every request this page makes (who is logged in, the next question, an answer) goes to a model; this panel shows what it does with each one, step by step."));
      return;
    }
    const head = el("div", `insp-head insp-${tone(r)}`);
    const dot = el("span", "insp-dot");
    dot.setAttribute("aria-hidden", "true");
    head.append(dot, el("span", "insp-title", `${r.method} ${r.path}`), el("span", "insp-status", r.state === "pending" ? "pending" : String(r.status || "no answer")), el("span", "insp-what", headline(r)), el("span", "insp-clock", dur(elapsed(r))));
    detail.append(head);

    const run = r.run;
    if (run && r.state !== "pending") {
      const t = run.time ?? {};
      const facts = [
        t.responses ? `${t.responses} model response${t.responses === 1 ? "" : "s"}` : null,
        t.calls != null ? `${t.calls} tool call${t.calls === 1 ? "" : "s"}` : null,
        t.queue_ms != null ? `in line ${dur(t.queue_ms)}` : null,
        t.model_ms != null ? `thinking ${dur(t.model_ms)}` : null,
        t.tools_ms != null ? `tools ${dur(t.tools_ms)}` : null,
        run.input_tokens != null ? `${num(run.input_tokens + (run.cache_read_tokens ?? 0))} tokens in, ${num(run.output_tokens)} out` : null,
        usd(run.cost_usd),
        run.handed_up ? "handed up to a stronger model" : null,
      ].filter(Boolean);
      if (facts.length) detail.append(el("p", "insp-facts", facts.join(" · ")));
    }

    const tabs = el("div", "insp-tabs");
    tabs.setAttribute("role", "tablist");
    for (const [id, label] of [["trace", "Trace"], ["request", "Request"], ["response", "Response"]]) {
      const b = el("button", "insp-tab" + (tab === id ? " insp-on" : ""), label);
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(tab === id));
      b.addEventListener("click", () => {
        tab = id;
        render();
      });
      tabs.append(b);
    }
    detail.append(tabs);
    if (tab === "trace") detail.append(traceView(r));
    else if (tab === "request") {
      const box = el("div", "insp-io insp-flat");
      box.append(el("span", "insp-io-h", `${r.method} ${r.path}`), el("pre", "", r.body === undefined ? "(no body)" : pretty(redact(r.body))));
      detail.append(box);
    } else {
      const box = el("div", "insp-io insp-flat");
      const text = r.state === "pending" ? "(not answered yet)" : pretty(r.response);
      box.append(el("span", "insp-io-h", r.state === "pending" ? "pending" : `HTTP ${r.status || "–"}`), el("pre", "", text.length > 20_000 ? text.slice(0, 20_000) + "\n… (cut)" : text || "(empty)"));
      detail.append(box);
    }
  }

  function paint() {
    paintBar();
    if (minimized) return;
    const cur = current();
    // Keep the reader's place: repainting must not scroll the pane they are reading.
    const top = detail.scrollTop, ltop = list.scrollTop;
    const follow = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
    paintList(cur);
    paintDetail(cur);
    detail.scrollTop = top;
    list.scrollTop = follow ? list.scrollHeight : ltop;
  }

  // ---------- the finished run, in full ----------
  async function fetchRun(r) {
    if (!r.job) return;
    r.loading = true;
    const headers = { accept: "application/json", "x-ia-session": S.session?.() ?? "" };
    const get = async (url) => {
      try {
        const res = await fetch(url, { headers, credentials: "same-origin" });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };
    const [run, act] = await Promise.all([get(`/_ia/jobs/${r.job}/run`), headers["x-ia-session"] ? get("/_ia/activity?limit=40") : null]);
    if (run && Array.isArray(run.spans)) r.run = run;
    const item = act?.items?.find((i) => i.job?.id === r.job);
    if (item?.job?.trace) {
      r.trace = item.job.trace;
      r.created = item.job.created_at;
    }
    r.loading = false;
    render();
  }

  // ---------- following the page's requests ----------
  S.watch((type, d) => {
    if (type === "start") {
      reqs.push({ id: d.id, method: d.method, path: d.path, body: d.body, at: d.at, state: "pending", progress: null, run: null, trace: null });
      while (reqs.length > MAX) reqs.shift();
      // A new request takes the view unless the reader picked one that is still going on.
      const cur = reqs.find((r) => r.id === selected);
      if (!cur || cur.state !== "pending") selected = null;
    } else {
      const r = reqs.find((x) => x.id === d.id);
      if (!r) return;
      if (type === "progress") {
        r.progress = d.progress;
        if (d.job) r.job = d.job;
      } else {
        Object.assign(r, { state: "done", status: d.status, response: d.body, ran: d.ran, via: d.via, ms: d.ms, job: d.job ?? r.job });
        void fetchRun(r);
      }
    }
    render();
  });
  // The clocks and the open spans keep moving while something is out.
  setInterval(() => {
    if (reqs.some((r) => r.state === "pending")) render();
  }, 250);

  document.body.append(root);
  layout();
  paint();
})();
