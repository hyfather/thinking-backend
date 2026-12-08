"use strict";
// The inspector: a panel docked to the bottom edge of the page, like a browser's web inspector,
// for a backend where every request is read and answered by a model. It is where the wait goes:
// the requests this page sent, and for each one who had it, every response the model gave, every
// tool it called (what it asked for, what came back), what was saved, and what it answered.
//
//   - Live: it listens to status.js (window.IAStatus.watch) for a request starting, each progress
//     report the gateway sends while a model works (src/progress.ts), and the answer.
//   - In full, once a run has answered: where the time went and the run's size
//     (GET /_ia/jobs/<id>/run), and the tool calls' arguments and results from this browser's own
//     activity log (GET /_ia/activity), which only the visitor who sent a request can read.
//   - Earlier: what this browser sent before this page loaded, from the same log. The site's owner
//     can switch to every visitor's requests.
//
// A request of this browser's own can be sent again on another of the site's models (the list is
// GET /_ia/info/models): the new run comes in beside the first, to compare who answered how.
//
// It can be filtered and searched, resized by its top edge, maximized, and minimized to a one-line
// bar that still says what the backend is doing; it remembers how it was left. Until the reader
// has opened or closed it, it is that bar on a page with nothing to show, and opens with the
// first request. Other scripts reach it as window.IA.inspector: { open(job) }.
//
// On a phone it is a bottom sheet that rests at one of three heights, and a swipe of the bar
// moves it between them: the bar alone; docked to the bottom third of the screen, where it stays
// put and leaves the page above it free to scroll; and the whole screen. Docked, it follows the
// request the page sent last: a rail of requests across its top (swiped sideways, tapped to pick
// one) and the picked one's timeline under it, kept scrolled to its newest step while it runs.
// Full screen it is the list of requests, and picking one pushes its detail in its place, with a
// way back and to its neighbours.
//
// The page's Content-Security-Policy allows no inline styles: sizes are set through the CSSOM.
(() => {
  const S = window.IAStatus;
  if (!S?.watch) return;

  const MAX_LIVE = 80;
  const MIN_H = 160, BAR_H = 36;
  const PAGE_START = Date.now();
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const btn = (cls, text, title) => {
    const b = el("button", cls, text);
    b.type = "button";
    if (title) b.title = title;
    return b;
  };
  const dur = (ms) => (ms == null || !isFinite(ms) ? "" : ms < 0.5 ? "<1 ms" : ms < 995 ? Math.round(ms) + " ms" : ms < 10_000 ? (ms / 1000).toFixed(1) + " s" : ms < 60_000 ? Math.round(ms / 1000) + " s" : Math.floor(ms / 60_000) + " m " + Math.round((ms % 60_000) / 1000) + " s");
  const num = (n) => (n == null ? "–" : n.toLocaleString("en-US"));
  const usd = (c) => (c == null ? null : c === 0 ? "$0" : c < 0.0001 ? "<$0.0001" : c < 0.01 ? "$" + c.toFixed(4) : "$" + c.toFixed(3));
  const clockTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const parse = (s) => {
    if (typeof s !== "string") return s ?? null;
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  const pretty = (v) => {
    if (v == null || v === "") return "";
    const x = typeof v === "string" ? (parse(v) ?? v) : v;
    if (typeof x === "string") return x;
    try {
      return JSON.stringify(x, null, 2);
    } catch {
      return String(v);
    }
  };
  const nick = (m, engine) => {
    if (!m) return null;
    if (m === "mock") return "Mock engine";
    const x = /(?:^|[./])claude-([a-z]+)-/.exec(m);
    const n = x ? x[1][0].toUpperCase() + x[1].slice(1) : m.replace(/^.*\//, "");
    return engine === "mock" ? `${n} (mock)` : n;
  };
  const fullModel = (m) => {
    const x = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(m ?? "");
    return x ? `Claude ${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : m === "mock" ? "The mock engine" : (m ?? "–");
  };
  // What the page sent, as the backend keeps it: a password never gets as far as the model.
  const SECRET = /pass(word|wd|phrase)?$|secret|token/i;
  const redact = (body) => (body && typeof body === "object" && !Array.isArray(body) ? Object.fromEntries(Object.entries(body).map(([k, v]) => [k, SECRET.test(k) && v !== "[redacted]" ? "[sealed: the model never sees it]" : v])) : body);

  // ---------- the words ----------
  // Who answered, when it wasn't a fresh run: [chip, sentence].
  const VIA = {
    cache: ["cache", "No run: a model wrote this answer earlier, and nothing it read has changed."],
    edge: ["edge cache", "No run: the edge held an answer a model wrote earlier."],
    reflex: ["reflex", "No run: a model refused this once and taught the gateway to refuse it."],
    blocked: ["blocked", "No run: a model blocked this browser earlier."],
    gateway: ["gateway", "No run: the gateway turned it away."],
    budget: ["budget", "No run: out of model budget for now."],
    handler: ["handler", "No run: answered by code a model wrote and a person approved."],
    bff: ["old backend", "Answered by app code, not a model: this backend needs redeploying."],
    coalesced: ["joined a run", "Joined an identical request already with a model."],
  };
  const TOOL = {
    db_query: "queried the database",
    db_get: "read a row",
    db_rows: "put a query's rows into the response",
    db_insert: "staged an insert",
    db_update: "staged an update",
    db_delete: "staged a delete",
    db_increment: "staged a counter change",
    db_match_sealed: "asked which rows hold this visitor's sealed value",
    check_password: "asked whether the sealed password is this account's",
    start_session: "logged this visitor in",
    end_session: "logged this visitor out",
    restrict_client: "turned this visitor away for a while",
    learn_reflex: "taught the gateway a reflex",
    hand_up: "handed the request to a stronger model",
    escalate: "told the site's owner",
    traffic_stats: "read visitor statistics",
    http_fetch: "called another service",
    propose_handler: "proposed compiled code",
  };
  const LETTER = "ABCD";
  const ROUTE = {
    "GET /api/name": () => "Think up a name",
    "POST /api/register": (b) => "Sign up" + (typeof b?.username === "string" ? " as " + b.username : ""),
    "POST /api/login": (b) => "Log in" + (typeof b?.username === "string" ? " as " + b.username : ""),
    "POST /api/logout": () => "Log out",
    "GET /api/me": () => "Who is logged in",
    "GET /api/quiz": () => "The next question",
    "GET /api/quiz/review": () => "The review",
    "GET /api/leaderboard": () => "The leaderboard",
    "POST /api/quiz/answer": (b) => `Answer question ${b?.question ?? ""}${Number.isInteger(b?.choice) ? ": " + (LETTER[b.choice] ?? b.choice) : ""}`,
  };
  const titleOf = (r) => (ROUTE[`${r.method} ${r.path}`] ?? (() => `${r.method} ${r.path}`))(typeof r.body === "object" ? r.body : parse(r.body));
  // Where a request still out is, in a web server's words: in the accept queue, a worker parsing
  // it, the handler running (its tool calls), forwarded upstream to a stronger model, committing.
  const STAGE = { sent: "sent", queued: "queued", retrying: "requeued", reading: "parsing", working: "handling", handed_up: "forwarded", saving: "committing" };
  // How it came out, in a word or two, for the list.
  function outcome(r) {
    if (r.state === "pending") return STAGE[r.progress?.stage ?? "sent"] ?? r.progress.stage.replace("_", " ");
    if (r.state === "expired") return "expired";
    if (!r.status) return "no answer";
    const res = typeof r.response === "object" ? r.response : parse(r.response);
    const key = `${r.method} ${r.path}`;
    if (key === "POST /api/quiz/answer" && r.status === 200 && typeof res?.correct === "boolean") return res.correct ? "correct" : "wrong";
    if (key === "POST /api/register" && r.status === 201) return "created";
    if (r.status < 400) return String(r.status);
    return `${r.status} ${r.status === 429 || r.status === 503 ? "turned away" : r.status >= 500 ? "failed" : "refused"}`;
  }

  // ---------- motion ----------
  // The panel is repainted whole, several times a second while a run is out, so nothing may
  // animate just because it was drawn again. A thing enters once (`enter`), and what keeps
  // moving (a live dot, the bar of a step still going on) is set to the phase the clock says it
  // is at (`phase`), so a repaint never restarts it.
  const seen = new Set();
  const enter = (node, key, delay = 0) => {
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > 4000) seen.clear();
    node.classList.add("insp-in");
    if (delay) node.style.animationDelay = delay + "ms";
    return true;
  };
  const phase = (node, period) => ((node.style.animationDelay = -(Date.now() % period) + "ms"), node);
  const liveDot_ = (cls = "insp-dot") => {
    const d = el("span", cls);
    d.setAttribute("aria-hidden", "true");
    return phase(d, 1600);
  };

  // ---------- state ----------
  const live = []; // this page's requests, oldest first
  let history = []; // this browser's earlier ones (or, for the owner, everyone's), newest first
  let older = null; // the cursor for the page before
  let scope = "mine";
  let admin = false;
  let selected = null; // an entry's key; null follows the newest
  let tab = "timeline";
  let filter = "all";
  let query = "";
  const open = new Set(); // expanded tool calls: "<entry key>:<n>"
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem("ia.inspector.v1")) ?? {};
    } catch {
      return {};
    }
  })();
  // Narrow (a phone, or a phone-sized window): one pane at a time, the list or a request.
  const compactQ = window.matchMedia("(max-width: 760px)");
  let drill = false; // narrow only: a request is open in place of the list
  // Until the reader opens or closes it, it follows what there is to show: the bar alone on a
  // page that has sent nothing, the panel once there is a request. A phone keeps to the bar, and
  // so does a page that shows each answer itself (<body data-inspector="min">: /arena).
  let auto = typeof saved.min !== "boolean" && !compactQ.matches && document.body.dataset.inspector !== "min";
  let minimized = typeof saved.min === "boolean" ? saved.min : true;
  let maximized = false;
  // The part of the window the reader can see. On a phone that is the visual viewport: it shrinks
  // under the keyboard and under a browser's toolbars, where innerHeight may not (iOS Safari).
  const vv = window.visualViewport;
  const viewH = () => (vv && vv.scale < 1.01 ? Math.round(vv.height) : window.innerHeight);
  const maxH = () => Math.max(MIN_H, viewH() - 64);
  const fit = (h) => Math.min(Math.max(h, MIN_H), maxH());
  // The open height the reader chose. The window's height changes as a phone's address bar comes
  // and goes, so it is fitted to the window when drawn, not cut down to it for good.
  let height = Number(saved.h) > 0 ? Number(saved.h) : Math.max(340, Math.round(viewH() * 0.4));
  // A phone's docked height: a third of the screen. Worked out once for the window's width (it
  // changes as the phone turns), not on each resize: the address bar coming and going as the page
  // scrolls would otherwise make the sheet, and the room left for the page above it, bob.
  let dockW = 0, dockPx = 0;
  const dockH = () => {
    if (dockW !== window.innerWidth || !dockPx) (dockW = window.innerWidth), (dockPx = Math.max(230, Math.round(viewH() / 3)));
    return Math.min(dockPx, maxH());
  };
  const docked = () => compactQ.matches && !minimized && !maximized;
  const persist = () => {
    try {
      localStorage.setItem("ia.inspector.v1", JSON.stringify({ min: minimized, h: height }));
    } catch {
      /* private mode: it still works for this page */
    }
  };

  // ---------- what the spans add up to ----------
  function split(spans) {
    const t = { queue_ms: 0, model_ms: 0, tools_ms: 0, save_ms: 0, responses: 0, calls: 0 };
    for (const s of spans ?? []) {
      if (s.k === "queue") t.queue_ms += s.ms;
      else if (s.k === "model") (t.model_ms += s.ms), t.responses++;
      else if (s.k === "calls") (t.tools_ms += s.ms), (t.calls += s.calls.length);
      else if (s.k === "save") t.save_ms += s.ms;
    }
    return t;
  }
  const spansOf = (r) => (r.run ?? r.progress)?.spans ?? [];
  const timeOf = (r) => (r.run ?? r.progress)?.time ?? split(spansOf(r));
  const elapsed = (r) => (r.state === "pending" && r.live ? Date.now() - r.at : (r.ms ?? r.run?.elapsed_ms ?? null));
  const modelOf = (r) => {
    const p = r.run ?? r.progress;
    return nick(p?.model, p?.engine) ?? (r.ran ? nick(r.ran.model, r.ran.engine) : null);
  };
  const tone = (r) => (r.state === "pending" ? "live" : r.state === "expired" ? "idle" : !r.status || r.status >= 500 ? "bad" : r.status >= 400 ? "no" : "ok");
  const ranModel = (r) => !r.via || r.via === "agent" || r.via === "coalesced";
  function headline(r) {
    if (r.state === "pending") return r.progress?.title ?? (r.live ? "Sent: waiting for the backend to accept it" : "A worker has it");
    if (r.state === "expired") return "Answered. This run's details are no longer kept.";
    if (!r.status) return "No answer: the backend couldn't be reached.";
    if (!ranModel(r)) return VIA[r.via]?.[1] ?? "Answered without a run.";
    const name = modelOf(r);
    return `${name ?? "A model"} parsed the HTTP request and wrote this response${r.via === "coalesced" ? ", for an identical request already in flight" : ""}.`;
  }

  // An entry from this browser's activity log (src/gateway.ts activity()), in the same shape as a live one.
  function fromLog(it) {
    const j = it.job;
    const state = it.state === "queued" || it.state === "running" ? "pending" : it.state === "expired" ? "expired" : "done";
    const spans = it.spans ?? [];
    return {
      key: "h" + it.id,
      live: false,
      mine: it.mine !== false,
      who: it.mine === false ? `${(it.client ?? "").slice(0, 6) || "someone"} · ${it.ua ? it.ua.slice(0, 40) : "no user agent"}` : null,
      method: it.method,
      path: it.path,
      query: it.query ?? null,
      pin: j?.pin ?? null,
      body: parse(it.body) ?? it.body ?? undefined,
      at: it.at,
      state,
      status: it.status ?? 0,
      response: parse(it.response) ?? it.response,
      via: it.handled_by === "agent" ? "agent" : it.handled_by,
      ms: it.ms,
      job: j?.id ?? null,
      trace: j?.trace ?? null,
      created: j?.created_at ?? null,
      error: j?.error ?? null,
      run: j ? { spans, time: split(spans), model: j.model, engine: j.model === "mock" ? "mock" : "claude", elapsed_ms: it.ms, turns: j.turns, input_tokens: j.input_tokens, output_tokens: j.output_tokens, cache_read_tokens: j.cache_read_tokens, cost_usd: j.cost_usd, warm: j.warm, run_ms: j.run_ms, access: j.access } : null,
      progress: null,
    };
  }

  // Everything to show, newest first: this page's requests, then what came before it.
  const entries = () => (scope === "all" ? history : [...live].reverse().concat(history));
  const matches = (r) => {
    if (filter === "runs" && !(ranModel(r) && (r.job || r.state === "pending"))) return false;
    if (filter === "norun" && (ranModel(r) || r.state === "pending")) return false;
    if (filter === "errors" && !(r.state !== "pending" && (!r.status || r.status >= 400))) return false;
    if (!query) return true;
    const hay = `${r.method} ${r.path} ${titleOf(r)} ${r.status} ${outcome(r)} ${modelOf(r) ?? ""} ${VIA[r.via]?.[0] ?? ""} ${(r.trace ?? []).filter((s) => s.kind === "tool").map((s) => s.name).join(" ")}`.toLowerCase();
    return query.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
  };
  const shown = () => entries().filter(matches);
  const current = (list = shown()) => list.find((r) => r.key === selected) ?? list[0] ?? null;

  // ---------- the frame ----------
  const root = el("section", "insp");
  root.setAttribute("aria-label", "Inspector: what the backend is doing with this page's requests");
  const grip = el("div", "insp-grip");
  grip.setAttribute("aria-hidden", "true");

  const bar = el("div", "insp-bar");
  const sweep = el("span", "insp-sweep"); // a line across the top edge while a model is working
  sweep.setAttribute("aria-hidden", "true");
  const toggle = btn("insp-toggle", null);
  const chev = el("span", "insp-chev");
  chev.setAttribute("aria-hidden", "true");
  toggle.append(chev, el("span", "insp-name", "Inspector"));
  const liveBtn = btn("insp-live", null);
  const liveDot = el("span", "insp-dot");
  liveDot.setAttribute("aria-hidden", "true");
  const liveText = el("span", "insp-live-text");
  const liveClock = el("span", "insp-clock");
  liveBtn.append(liveDot, liveText, liveClock);
  const sum = el("span", "insp-sum");
  const maxBtn = btn("insp-icon insp-maxbtn", "⤢", "Fill the window");
  maxBtn.setAttribute("aria-label", "Fill the window");
  const minBtn = btn("insp-icon", "–", "Minimize (Esc)");
  minBtn.setAttribute("aria-label", "Minimize the inspector");
  bar.append(toggle, liveBtn, sum, maxBtn, minBtn);

  const body = el("div", "insp-body");
  const side = el("div", "insp-side");
  const tools = el("div", "insp-tools");
  const search = el("input", "insp-search");
  search.type = "search";
  search.placeholder = "Filter: path, status, tool…";
  search.setAttribute("aria-label", "Filter requests");
  const chips = el("div", "insp-chips");
  chips.setAttribute("role", "radiogroup");
  chips.setAttribute("aria-label", "Show");
  const chipEls = [["all", "All"], ["runs", "Model runs"], ["norun", "No run"], ["errors", "Refused or failed"]].map(([id, label]) => {
    const b = btn("insp-chip", label);
    b.setAttribute("role", "radio");
    b.dataset.f = id;
    b.addEventListener("click", () => {
      filter = id;
      render();
    });
    chips.append(b);
    return b;
  });
  const scopeEl = el("div", "insp-chips insp-scope");
  scopeEl.setAttribute("role", "radiogroup");
  scopeEl.setAttribute("aria-label", "Whose requests");
  scopeEl.hidden = true;
  const scopeEls = [["mine", "Mine"], ["all", "Everyone"]].map(([id, label]) => {
    const b = btn("insp-chip", label);
    b.setAttribute("role", "radio");
    b.addEventListener("click", () => {
      if (scope === id) return;
      scope = id;
      history = [];
      older = null;
      selected = null;
      render();
      void loadHistory();
    });
    scopeEl.append(b);
    return [id, b];
  });
  const top = el("div", "insp-toprow");
  top.append(search, scopeEl);
  tools.append(top, chips);
  const list = el("ol", "insp-list");
  list.setAttribute("aria-label", "Requests");
  list.tabIndex = 0;
  const foot = el("div", "insp-foot");
  const moreBtn = btn("insp-more", "Earlier requests");
  const clearBtn = btn("insp-more", "Clear");
  foot.append(moreBtn, clearBtn);
  side.append(tools, list, foot);
  // Narrow only: the line over an open request, back to the list and on to its neighbours.
  // Docked only: the requests in a row, newest first, to follow the newest or pick another. The
  // first chip opens the whole list.
  const rail = el("div", "insp-rail");
  rail.setAttribute("role", "toolbar");
  rail.setAttribute("aria-label", "Requests");
  const allBtn = btn("insp-pill insp-all", null, "All requests");
  allBtn.append(el("span", "insp-all-i", "☰"), el("span", null, "All"));
  allBtn.setAttribute("aria-label", "All requests, full screen");
  const crumb = el("div", "insp-crumb");
  const backBtn = btn("insp-back", null, "Back to the requests");
  backBtn.append(el("span", "insp-back-c", "‹"), el("span", null, "Requests"));
  const crumbPos = el("span", "insp-pos");
  const prevBtn = btn("insp-icon insp-step", "‹", "The newer request");
  prevBtn.setAttribute("aria-label", "The newer request");
  const nextBtn = btn("insp-icon insp-step", "›", "The older request");
  nextBtn.setAttribute("aria-label", "The older request");
  crumb.append(backBtn, crumbPos, prevBtn, nextBtn);
  const detail = el("div", "insp-detail");
  const pane = el("div", "insp-pane");
  pane.append(rail, crumb, detail);
  body.append(side, pane);
  root.append(sweep, grip, bar, body);

  let closing = null;
  // The bar's height comes from the stylesheet (taller where fingers point); the safe area under
  // it (an iPhone's home indicator) is added on top, so nothing sits beneath the indicator.
  const barH = () => (bar.offsetHeight || BAR_H - 1) + 1; // and the panel's top border
  let padded = "";
  function layout() {
    const h = minimized ? barH() : maximized ? maxH() : compactQ.matches ? dockH() : fit(height);
    root.classList.toggle("insp-min", minimized);
    root.classList.toggle("insp-max", maximized && !minimized);
    root.classList.toggle("insp-dock", docked());
    root.classList.toggle("insp-drill", drill);
    root.style.setProperty("--insp-h", h + "px");
    // Room under the page for the panel. Written only when it changes: a new padding while the
    // reader scrolls moves the end of the page under their finger. The same room is kept clear
    // when the page brings something into view (a focused button, a link to an anchor), so it
    // isn't brought to rest under the panel.
    const pad = `calc(${h}px + env(safe-area-inset-bottom, 0px))`;
    if (pad !== padded) document.body.style.paddingBottom = document.documentElement.style.scrollPaddingBottom = padded = pad;
    toggle.setAttribute("aria-expanded", String(!minimized));
    toggle.title = minimized ? "Open the inspector" : "Minimize the inspector";
    // Closing: what is inside fades as the panel comes down, then goes. Opening: it rises in.
    clearTimeout(closing);
    if (minimized && !body.hidden) {
      root.classList.add("insp-closing");
      closing = setTimeout(() => ((body.hidden = true), root.classList.remove("insp-closing")), 240);
    } else if (!minimized) {
      root.classList.remove("insp-closing");
      if (body.hidden) (body.hidden = false), body.classList.remove("insp-rise"), void body.offsetWidth, body.classList.add("insp-rise");
    }
    maxBtn.hidden = minBtn.hidden = sum.hidden = minimized;
    maxBtn.textContent = maximized ? "⤡" : "⤢";
    maxBtn.title = maximized ? (compactQ.matches ? "Back to the bottom third" : "Back to its size") : "Fill the window";
    navBtn?.setAttribute("aria-expanded", String(!minimized));
    seat();
  }
  // Keep the panel where it can be seen. It is fixed to the bottom of the layout viewport, and a
  // phone's browser can lay its own toolbar over that edge: Safari's bottom address bar (on
  // iOS 26 it floats over the page, and can be left out of place after the keyboard goes), a
  // keyboard. Whatever of the panel falls below the visible part of the window lifts it by as much.
  // Under the keyboard it stays put unless the reader is typing in it (its search): then the
  // keyboard would cover the very field they are in.
  let lift = 0;
  function seat() {
    let want = 0;
    if (vv && vv.scale < 1.01) {
      const seen = vv.offsetTop + vv.height;
      want = Math.max(0, Math.round(root.getBoundingClientRect().bottom + lift - seen));
      if (want > 120 && !root.contains(document.activeElement)) want = 0;
    }
    if (want === lift) return;
    lift = want;
    root.style.setProperty("--insp-lift", want + "px");
  }
  let seating = false;
  const reseat = () => {
    if (seating) return;
    seating = true;
    requestAnimationFrame(() => ((seating = false), seat()));
  };
  vv?.addEventListener("resize", reseat);
  vv?.addEventListener("scroll", reseat);
  window.addEventListener("scroll", reseat, { passive: true });
  root.addEventListener("focusin", reseat);
  root.addEventListener("focusout", reseat);
  const setMin = (v) => {
    auto = false;
    minimized = v;
    persist();
    layout();
    render();
  };
  // Something to show, and the reader hasn't said how they want the panel: open it, this once.
  const wake = () => {
    if (!auto) return;
    auto = false;
    if (!minimized) return;
    minimized = false;
    layout();
  };
  // Its switch in the site's menu (site/public/nav.js).
  const navBtn = document.getElementById("activity-btn");
  const navLabel = document.getElementById("activity-label");
  const navBadge = document.getElementById("activity-badge");
  navBtn?.addEventListener("click", () => setMin(!minimized));
  toggle.addEventListener("click", () => setMin(!minimized));
  minBtn.addEventListener("click", () => setMin(true));
  maxBtn.addEventListener("click", () => {
    maximized = !maximized;
    if (maximized) fromDock();
    layout();
    render();
  });
  // From the dock to the whole screen: the request it was following stays open, with the way
  // back to the list over it.
  const fromDock = () => {
    if (compactQ.matches && shown().length) drill = true;
  };
  liveBtn.addEventListener("click", () => {
    const busy = live.findLast((r) => r.state === "pending");
    if (busy) (selected = busy.key), (filter = "all"), (query = search.value = ""), setDrill(true);
    if (minimized) setMin(false);
    else render();
  });
  // Narrow: into a request, and back out to the list. The list keeps its place.
  const setDrill = (v) => {
    if (!compactQ.matches) v = false;
    if (v === drill) return;
    drill = v;
    root.classList.toggle("insp-drill", drill);
    const into = drill ? pane : side;
    into.classList.remove("insp-push", "insp-pop");
    void into.offsetWidth;
    into.classList.add(drill ? "insp-push" : "insp-pop");
    if (drill) detail.scrollTop = 0;
    render();
  };
  backBtn.addEventListener("click", () => {
    setDrill(false);
    requestAnimationFrame(() => list.querySelector(".insp-sel")?.focus({ preventScroll: false }));
  });
  const step = (by) => {
    const all = shown();
    const i = all.findIndex((r) => r.key === current(all)?.key);
    const r = all[i + by];
    if (!r) return;
    selected = r.key;
    detail.scrollTop = 0;
    render();
  };
  prevBtn.addEventListener("click", () => step(-1));
  nextBtn.addEventListener("click", () => step(1));
  compactQ.addEventListener("change", () => {
    if (!compactQ.matches) drill = false;
    layout();
    render();
  });
  search.addEventListener("input", () => {
    query = search.value.trim();
    render();
  });
  clearBtn.addEventListener("click", () => {
    for (let i = live.length - 1; i >= 0; i--) if (live[i].state !== "pending") live.splice(i, 1);
    history = [];
    older = null;
    cleared = true;
    selected = null;
    open.clear();
    render();
  });
  moreBtn.addEventListener("click", () => void loadHistory(true));
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !minimized) {
      if (document.activeElement === search && search.value) return; // Esc clears the box first
      e.preventDefault();
      if (drill) return void backBtn.click(); // narrow: out of the request first
      setMin(true);
      toggle.focus();
    }
  });
  // Arrow keys walk the list.
  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const all = shown();
    if (!all.length) return;
    e.preventDefault();
    const i = Math.max(0, all.findIndex((r) => r.key === (current(all)?.key)));
    selected = all[Math.min(all.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))].key;
    paint();
    list.querySelector(".insp-sel")?.scrollIntoView({ block: "nearest" });
    list.querySelector(".insp-sel")?.focus();
  });
  // Drag the top edge to resize.
  grip.addEventListener("pointerdown", (e) => {
    if (minimized || compactQ.matches) return; // a phone's sheet has its resting heights: the bar's swipe
    e.preventDefault();
    maximized = false;
    root.classList.add("insp-drag"); // the height follows the pointer, not an easing
    grip.setPointerCapture(e.pointerId);
    const startY = e.clientY, startH = root.offsetHeight;
    const move = (m) => {
      height = fit(startH + (startY - m.clientY));
      layout();
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      root.classList.remove("insp-drag");
      persist();
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  // Swipe the bar, on a touch screen: up to open it or make it taller, down to make it shorter
  // or put it away. A tap still works the buttons on it; only a drag past a few pixels resizes.
  // On a phone the sheet comes to rest at the nearest of its heights (the bar, the bottom third,
  // the whole screen), counting where a flick was headed; the rail of requests across the docked
  // sheet's top drags it too, when the swipe is up or down rather than along it.
  let swallow = 0; // until when a click on the bar is the end of a drag, not a tap
  function swipeable(node) {
    node.addEventListener("click", (c) => performance.now() < swallow && (c.stopPropagation(), c.preventDefault()), { capture: true });
    node.addEventListener("pointerdown", (e) => {
      if ((e.pointerType === "mouse" && !compactQ.matches) || e.button > 0) return;
      const startY = e.clientY, startX = e.clientX;
      const wasMin = minimized, wasMax = maximized;
      const keep = height; // the open height to go back to if this ends minimized
      const startH = wasMin ? barH() : wasMax ? maxH() : compactQ.matches ? dockH() : fit(height);
      let dragging = false, lastY = startY, lastT = e.timeStamp, v = 0, h = startH;
      const move = (m) => {
        const dy = startY - m.clientY;
        if (!dragging) {
          if (Math.abs(dy) < 8 || Math.abs(dy) < Math.abs(m.clientX - startX)) return;
          dragging = true;
          root.classList.add("insp-drag"); // the sheet follows the finger, not an easing
          if (wasMin) (minimized = false), (body.hidden = false), root.classList.remove("insp-min"), render();
          try {
            node.setPointerCapture(m.pointerId);
          } catch {
            /* the pointer is gone already */
          }
        }
        if (m.timeStamp > lastT) v = (lastY - m.clientY) / (m.timeStamp - lastT);
        lastY = m.clientY;
        lastT = m.timeStamp;
        // Past the top or the bottom it gives a little, and no more.
        const raw = startH + dy, lo = barH(), hi = viewH() - 40;
        h = raw < lo ? lo - Math.min(24, (lo - raw) / 4) : raw > hi ? hi + Math.min(24, (raw - hi) / 4) : raw;
        root.style.setProperty("--insp-h", Math.max(barH(), h) + "px");
      };
      const up = () => {
        node.removeEventListener("pointermove", move);
        node.removeEventListener("pointerup", up);
        node.removeEventListener("pointercancel", up);
        if (!dragging) return;
        swallow = performance.now() + 450;
        root.classList.remove("insp-drag");
        // Where a flick was headed counts, not only where the finger let go.
        const to = h + Math.max(-1.5, Math.min(1.5, v)) * 160;
        if (compactQ.matches) {
          const stops = [barH(), dockH(), maxH()];
          const near = (y) => stops.reduce((best, sy, i) => (Math.abs(sy - y) < Math.abs(stops[best] - y) ? i : best), 0);
          const order = ["min", "dock", "max"];
          const from = order.indexOf(wasMin ? "min" : wasMax ? "max" : "dock");
          // Where the flick was headed, but a flick goes one stop on from where it started, or
          // from where the finger got to: only a finger dragged past a stop skips it.
          const finger = near(h);
          let at = Math.max(Math.min(finger, from - 1), Math.min(Math.max(finger, from + 1), near(to)));
          // A short swipe still goes one stop on, in the direction it went.
          if (at === from && Math.abs(h - startH) > 24) at = Math.max(0, Math.min(2, from + Math.sign(h - startH)));
          const next = order[at];
          if (at !== from) navigator.vibrate?.(8);
          if (next === "min") {
            minimized = false; // so setMin animates it down from where the finger left it
            maximized = false;
            return setMin(true);
          }
          maximized = next === "max";
          if (maximized && !wasMax) fromDock();
        } else if (to < MIN_H * 0.8) {
          height = wasMin ? keep : Math.max(keep, MIN_H);
          minimized = maximized = false;
          return setMin(true);
        } else if (to > viewH() - 110) (maximized = true), (height = keep);
        else (maximized = false), (height = fit(to));
        if (wasMin) auto = false;
        minimized = false;
        persist();
        layout();
        render();
      };
      node.addEventListener("pointermove", move);
      node.addEventListener("pointerup", up);
      node.addEventListener("pointercancel", up);
    });
  }
  swipeable(bar);
  swipeable(rail);
  // The window changed size. On a phone that is mostly the address bar sliding in or out as the
  // page scrolls: the panel follows at once rather than easing after it, which made it bob.
  const relayout = () => {
    root.classList.add("insp-drag");
    layout();
    void root.offsetHeight; // the new height lands with no transition on
    root.classList.remove("insp-drag");
  };
  window.addEventListener("resize", relayout);
  vv?.addEventListener("resize", relayout);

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
    const busy = live.filter((r) => r.state === "pending");
    const r = busy[busy.length - 1] ?? live[live.length - 1] ?? null;
    root.classList.toggle("insp-busy", busy.length > 0);
    let text;
    liveDot.hidden = !r;
    if (!r) {
      text = "";
      liveClock.textContent = "";
    } else if (r.state === "pending") {
      text = `${titleOf(r)} · ${headline(r)}${busy.length > 1 ? ` · and ${busy.length - 1} more` : ""}`;
      liveClock.textContent = dur(elapsed(r));
    } else {
      text = `${titleOf(r)} · ${outcome(r)} · ${ranModel(r) ? (modelOf(r) ?? "a model") : (VIA[r.via]?.[0] ?? "no run")}`;
      liveClock.textContent = dur(r.ms);
    }
    // The line changes when the model moves on: the new one comes up as the old one goes.
    if (text !== liveText.textContent) {
      liveText.textContent = text;
      liveText.classList.remove("insp-swap");
      void liveText.offsetWidth;
      liveText.classList.add("insp-swap");
    }
    // What this page has cost so far, in model time and money.
    const runs = live.filter((x) => x.state === "done" && x.run);
    const think = runs.reduce((a, x) => a + (timeOf(x).model_ms ?? 0), 0);
    const cost = runs.reduce((a, x) => a + (x.run.cost_usd ?? 0), 0);
    sum.textContent = live.length ? [`${live.length} request${live.length === 1 ? "" : "s"}`, runs.length ? `${runs.length} run${runs.length === 1 ? "" : "s"}` : null, think ? `${dur(think)} thinking` : null, cost ? usd(cost) : null].filter(Boolean).join(" · ") : "";
    if (navBtn) {
      navBtn.classList.toggle("busy", busy.length > 0);
      if (navLabel) navLabel.textContent = busy.length ? "Thinking…" : "Inspector";
      if (navBadge) (navBadge.hidden = busy.length === 0), (navBadge.textContent = String(busy.length));
    }
  }

  // A thin strip of where a run's time went: in line, thinking, tool calls.
  function strip(r) {
    const s = el("span", "insp-strip");
    const t = timeOf(r);
    const total = (t.queue_ms ?? 0) + (t.model_ms ?? 0) + (t.tools_ms ?? 0) + (t.save_ms ?? 0);
    if (!total) return s;
    for (const [k, ms] of [["queue", t.queue_ms], ["model", t.model_ms], ["tool", t.tools_ms], ["save", t.save_ms]]) {
      if (!ms) continue;
      const i = el("i", "insp-k-" + k);
      i.style.width = (ms / total) * 100 + "%";
      s.append(i);
    }
    return s;
  }

  function paintList(all, cur) {
    for (const b of chipEls) b.setAttribute("aria-checked", String(b.dataset.f === filter));
    for (const [id, b] of scopeEls) b.setAttribute("aria-checked", String(id === scope));
    scopeEl.hidden = !admin;
    const nodes = [];
    let divided = false;
    for (const r of all) {
      if (!r.live && !divided && scope === "mine" && all.some((x) => x.live)) {
        nodes.push(el("li", "insp-div", "Before this page loaded"));
        divided = true;
      }
      const li = el("li");
      const b = btn(`insp-req insp-${tone(r)}${cur && r.key === cur.key ? " insp-sel" : ""}${outcome(r) === "wrong" ? " insp-plain" : ""}`, null);
      if (r.live) enter(b, "req:" + r.key);
      const dot = liveDot_();
      const main = el("span", "insp-main");
      const asked = r.pin ? ` · asked for ${nick(r.pin)}` : "";
      main.append(el("span", "insp-t1", titleOf(r)), el("span", "insp-t2", r.who ? `${r.method} ${r.path}${asked} · ${r.who}` : `${r.method} ${r.path}${asked}`));
      const right = el("span", "insp-right");
      right.append(el("span", "insp-out", outcome(r)), el("span", "insp-took", r.live || r.state !== "pending" ? dur(elapsed(r)) : ""));
      b.append(dot, main, right, strip(r));
      b.addEventListener("click", () => {
        selected = r.key;
        if (compactQ.matches) setDrill(true);
        else render();
      });
      li.append(b);
      nodes.push(li);
    }
    if (!nodes.length) nodes.push(el("li", "insp-div", entries().length ? "Nothing matches the filter." : "Nothing sent yet."));
    list.replaceChildren(...nodes);
    moreBtn.hidden = !older;
    clearBtn.hidden = !entries().some((r) => r.state !== "pending");
  }

  // Docked: the requests in a row across the sheet. The chip of the one shown is kept in view.
  allBtn.addEventListener("click", () => {
    maximized = true;
    drill = false;
    layout();
    render();
  });
  let railOn = null;
  function paintRail(all, cur) {
    const left = rail.scrollLeft;
    const pills = all.map((r) => {
      const on = !!cur && r.key === cur.key;
      const b = btn(`insp-pill insp-${tone(r)}${on ? " insp-sel" : ""}${outcome(r) === "wrong" ? " insp-plain" : ""}`, null, `${titleOf(r)} · ${r.method} ${r.path}`);
      b.setAttribute("aria-pressed", String(on));
      if (r.live) enter(b, "pill:" + r.key);
      const took = r.live || r.state !== "pending" ? dur(elapsed(r)) : "";
      b.append(liveDot_(), el("span", "insp-pill-t", titleOf(r)), el("span", "insp-out", outcome(r)), el("span", "insp-took", took));
      b.addEventListener("click", () => {
        selected = r.key;
        detail.scrollTop = 0;
        render();
      });
      return b;
    });
    rail.replaceChildren(allBtn, ...(pills.length ? pills : [el("span", "insp-pill-none", entries().length ? "Nothing matches the filter." : "Nothing sent yet.")]));
    rail.scrollLeft = left;
    // A newly shown request: bring its chip into view, along the rail only (never the page).
    const key = cur?.key ?? null;
    if (key === railOn) return;
    railOn = key;
    const sel = rail.querySelector(".insp-sel");
    if (!sel) return;
    const lo = sel.offsetLeft - allBtn.offsetWidth - 12, hi = sel.offsetLeft + sel.offsetWidth + 12 - rail.clientWidth;
    const to = rail.scrollLeft < hi ? hi : rail.scrollLeft > lo ? lo : null;
    if (to != null) rail.scrollTo({ left: Math.max(0, to), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  // The run as rows on one timeline: in line, each model response, each tool call, what was
  // saved. From the spans the backend reports (live, or the finished run's), with the tool
  // calls' arguments and results and the model's own notes from the activity log once it is in.
  function rowsOf(r) {
    const p = r.run ?? r.progress;
    const tools = (r.trace ?? []).filter((s) => s.kind === "tool");
    const name = modelOf(r) ?? "The model";
    const rows = [];
    let n = 0;
    for (const s of spansOf(r)) {
      if (s.k === "queue") rows.push({ k: "queue", at: s.at, ms: s.ms, label: "Accept queue", text: s.open ? "waiting for a free worker" : "waited for a free worker", open: s.open });
      else if (s.k === "model") rows.push({ k: "model", at: s.at, ms: s.ms, label: `${nick(s.model, p?.engine) ?? name} thinking`, text: s.open ? "reading, deciding what to do next" : s.n ? `response ${s.n}` : "", open: s.open });
      else if (s.k === "save") rows.push({ k: "save", at: s.at, ms: s.ms, label: "Platform", text: "saved the writes in one transaction and ran the app's checks on them", open: s.open });
      else if (s.k === "mark") rows.push({ k: "mark", at: s.at, ms: 0, label: "", text: s.what });
      else if (s.k === "calls") {
        for (const c of s.calls) {
          const t = tools[n];
          const same = t && t.name === c.name;
          rows.push({ k: "tool", n, at: c.at, ms: c.ms, label: c.name, text: c.text && !/^used a tool$/i.test(c.text) ? c.text : (TOOL[c.name] ?? c.text ?? ""), ns: c.ns, err: c.err, refused: c.refused, args: same ? t.args : null, result: same ? t.result : null });
          n++;
        }
      }
    }
    if (r.trace && r.created) {
      for (const s of r.trace) {
        if (s.kind === "note" && s.text) rows.push({ k: "note", at: s.at - r.created, ms: 0, label: `${name} wrote`, text: s.text });
        else if (s.kind === "tripwire") rows.push({ k: "mark", at: s.at - r.created, ms: 0, label: "", text: `the app's checks caught it: ${s.tripped.map((t) => t.title).join("; ")}`, err: true });
        else if (s.kind === "error") rows.push({ k: "mark", at: s.at - r.created, ms: 0, label: "", text: `the run failed: ${s.message}`, err: true });
      }
      rows.sort((a, b) => a.at - b.at);
    }
    return rows;
  }

  function timeline(r) {
    const box = el("div", "insp-trace");
    if (r.state !== "pending" && (!r.status || !ranModel(r) || r.state === "expired")) {
      box.append(el("p", "insp-none", "No steps."));
      return box;
    }
    const rows = rowsOf(r);
    if (!rows.length) {
      box.append(el("p", "insp-none", r.state === "pending" ? "Sent. Nothing back from the backend yet." : r.loading ? "Fetching the run…" : "The run's steps weren't kept."));
      return box;
    }
    const total = Math.max(1, elapsed(r) ?? 1, ...rows.map((x) => x.at + x.ms));
    // The axis: four ticks across the run.
    const axis = el("div", "insp-axis");
    const ticks = el("span", "insp-ticks");
    for (let i = 0; i <= 4; i++) {
      const t = el("i", null, i === 0 ? "0" : dur((total * i) / 4));
      t.style.left = (i / 4) * 100 + "%";
      ticks.append(t);
    }
    const expandable = rows.filter((x) => x.k === "tool" && (x.args != null || x.result != null));
    const allOpen = expandable.length > 0 && expandable.every((x) => open.has(`${r.key}:${x.n}`));
    const all = btn("insp-link", expandable.length ? (allOpen ? "Collapse all" : "Expand all") : "");
    all.hidden = !expandable.length;
    all.addEventListener("click", () => {
      for (const x of expandable) (allOpen ? open.delete(`${r.key}:${x.n}`) : open.add(`${r.key}:${x.n}`)), seen.delete(`io:${r.key}:${x.n}`);
      render();
    });
    axis.append(all, ticks, el("span"));
    box.append(axis);
    let fresh = 0; // rows drawn for the first time in this paint come in one after another
    for (const x of rows) {
      const key = `${r.key}:${x.n}`;
      const can = x.k === "tool" && (x.args != null || x.result != null);
      const row = el(can ? "button" : "div", `insp-row insp-k-${x.k}${x.err ? " insp-err" : ""}${x.open ? " insp-open" : ""}`);
      if (can) {
        row.type = "button";
        row.setAttribute("aria-expanded", String(open.has(key)));
        row.addEventListener("click", () => {
          open.has(key) ? open.delete(key) : open.add(key);
          seen.delete("io:" + key); // it unfolds again the next time it is opened
          render();
        });
      }
      const what = el("span", "insp-what");
      const label = el("span", "insp-label", x.label);
      if (can) label.prepend(el("span", "insp-caret", open.has(key) ? "▾" : "▸"));
      what.append(label, el("span", "insp-text", (x.refused ? "refused by the platform: " : x.err && x.k === "tool" ? "failed: " : "") + x.text + (x.ns && !x.text.includes(x.ns) ? ` (${x.ns})` : "")));
      const lane = el("span", "insp-lane");
      const fill = el("span", "insp-fill");
      const left = Math.min(99.4, (Math.max(0, x.at) / total) * 100);
      fill.style.left = left + "%";
      fill.style.width = Math.max(0.6, Math.min(100 - left, (x.ms / total) * 100)) + "%";
      lane.append(fill);
      if (enter(row, `row:${r.key}:${x.k}:${x.k === "tool" ? x.n : Math.round(x.at)}`, Math.min(fresh, 12) * 28)) {
        if (!x.open) (fill.classList.add("insp-grow"), (fill.style.animationDelay = Math.min(fresh, 12) * 28 + 60 + "ms"));
        fresh++;
      }
      if (x.open) phase(fill, 1400);
      row.append(el("span", "insp-at", "+" + (dur(Math.max(0, x.at)) || "0")), what, lane, el("span", "insp-ms", x.k === "mark" || x.k === "note" ? "" : dur(x.ms) + (x.open ? "…" : "")));
      box.append(row);
      if (can && open.has(key)) {
        const io = el("div", "insp-io");
        enter(io, "io:" + key);
        io.append(el("span", "insp-io-h", "asked"), el("pre", "", pretty(x.args) || "{}"), el("span", "insp-io-h", x.err ? "error" : "got back"), el("pre", x.err ? "insp-pre-err" : "", pretty(x.result) || "(nothing)"));
        box.append(io);
      }
    }
    if (r.state !== "pending" && !r.trace && r.job && !r.loading) box.append(el("p", "insp-hint", "What each tool was asked and what it returned isn't available for this run."));
    return box;
  }

  const copyBtn = (text, label = "Copy") => {
    const b = btn("insp-link", label);
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = "Copied";
      } catch {
        b.textContent = "Couldn't copy";
      }
      setTimeout(() => (b.textContent = label), 1200);
    });
    return b;
  };
  function codeBox(title, text, copy = text) {
    const box = el("div", "insp-code");
    const head = el("div", "insp-code-h");
    head.append(el("span", null, title), copyBtn(copy));
    box.append(head, el("pre", "", text.length > 30_000 ? text.slice(0, 30_000) + "\n… (cut)" : text || "(empty)"));
    return box;
  }
  const curl = (r) => {
    const b = r.body === undefined ? "" : ` \\\n  -H 'content-type: application/json' \\\n  -d '${JSON.stringify(redact(typeof r.body === "object" ? r.body : (parse(r.body) ?? r.body))).replace(/'/g, "'\\''")}'`;
    return `curl -i -X ${r.method} '${location.origin}${r.path}'${b}`;
  };

  function numbers(r) {
    const box = el("div", "insp-nums");
    const run = r.run;
    const t = timeOf(r);
    const total = (t.queue_ms ?? 0) + (t.model_ms ?? 0) + (t.tools_ms ?? 0) + (t.save_ms ?? 0);
    if (total) {
      const barEl = el("div", "insp-split");
      const legend = el("div", "insp-legend");
      for (const [k, label, ms] of [["queue", "In line", t.queue_ms], ["model", "Model thinking", t.model_ms], ["tool", "Tool calls", t.tools_ms], ["save", "Saving", t.save_ms]]) {
        if (!ms) continue;
        const i = el("i", "insp-k-" + k);
        i.style.width = (ms / total) * 100 + "%";
        barEl.append(i);
        const item = el("span", "insp-leg insp-k-" + k);
        item.append(el("i"), el("span", null, label), el("b", null, dur(ms)), el("span", "insp-pct", Math.round((ms / total) * 100) + "%"));
        legend.append(item);
      }
      box.append(barEl, legend);
    }
    const tiles = el("dl", "insp-tiles");
    const tile = (k, v, d) => {
      if (v == null || v === "") return;
      const w = el("div");
      w.append(el("dt", null, k), el("dd", null, String(v)));
      if (d) w.append(el("span", "insp-tile-d", d));
      tiles.append(w);
    };
    const p = run ?? r.progress;
    tile("Answered by", ranModel(r) ? (p?.model ? fullModel(p.model) : (r.ran ? fullModel(r.ran.model) : null)) : (VIA[r.via]?.[0] ?? "no run"), p?.engine === "mock" ? "the scripted stand-in" : null);
    tile("Total", dur(elapsed(r)), r.state === "pending" ? "so far" : "sent to answered");
    tile("Model responses", t.responses || null);
    tile("Tool calls", t.calls ?? null);
    tile("Turns", run?.turns);
    tile("Tokens in", run?.input_tokens != null ? num(run.input_tokens + (run.cache_read_tokens ?? 0)) : null, run?.cache_read_tokens ? `${num(run.cache_read_tokens)} from the prompt cache` : null);
    tile("Tokens out", run?.output_tokens != null ? num(run.output_tokens) : null);
    tile("Cost", usd(run?.cost_usd));
    tile("Agent", run?.warm == null ? null : run.warm ? "warm" : "cold start", run?.warm ? "already running when the request came" : null);
    if (run?.handed_up) tile("Handed up", "yes", "the first model suspected a trick");
    tile("Sent", clockTime(r.at));
    if (!tiles.children.length && !total) box.append(el("p", "insp-none", "No numbers yet."));
    box.append(tiles);
    const a = run?.access;
    if (a) box.append(el("p", "insp-hint", `What the model was told about this browser: ${a.requests} request${a.requests === 1 ? "" : "s"} in the last ${a.window_min} minutes, ${a.last_min} in the last one${a.rate_limited ? `, ${a.rate_limited} rate-limited` : ""}${a.probes ? `, ${a.probes} probing scanner paths` : ""}${a.recent_rejections ? `, ${a.recent_rejections} turned down by a model` : ""}.`));
    return box;
  }

  // ---------- running a request again on another model ----------
  // The standard models, the calm slot's (GET /_ia/info/models), read when a request is first opened and
  // again after a minute: { models: [{ model, slots, provider }], retry: { ok, why } }.
  let choices = null, choicesAt = 0, choosing = false;
  async function loadChoices() {
    if (choosing || Date.now() - choicesAt < 60_000) return;
    choosing = true;
    const v = await get("/_ia/info/models");
    choosing = false;
    choicesAt = Date.now();
    if (v && Array.isArray(v.models)) (choices = v), render();
  }
  const SLOT = { default: "calm", elevated: "elevated", attack: "attack", ops: "ops" };
  // Why this request can't be sent again as it was, or null when it can.
  function cantRetry(r) {
    if (r.state === "pending") return "still going";
    if (!r.mine) return "someone else's request";
    if (!r.method || !r.path) return "not kept";
    const b = r.body;
    if (b !== undefined && b !== null && typeof b !== "object") return "its body wasn't JSON";
    if (b && JSON.stringify(b).includes('"[redacted]"')) return "it carried a password, which isn't kept";
    return null;
  }
  // The request as this page sent it: path and query, and its body.
  function retryOf(r) {
    let path = r.path;
    if (r.query && typeof r.query === "object" && !path.includes("?")) {
      const q = new URLSearchParams(r.query).toString();
      if (q) path += "?" + q;
    }
    const opts = { method: r.method };
    if (r.body !== undefined && r.body !== null && r.method !== "GET" && r.method !== "HEAD") opts.body = r.body;
    return { path, opts };
  }
  let retryFrom = null; // the entry being sent again, until its copy has started
  function retry(r, model) {
    const { path, opts } = retryOf(r);
    retryFrom = r;
    void S.api(path, { ...opts, model });
  }
  function retryRow(r) {
    if (!S.api || r.state === "pending") return null;
    void loadChoices();
    if (!choices?.models?.length) return null;
    const why = cantRetry(r);
    const off = why ?? (choices.retry?.ok === false ? choices.retry.why : null);
    const row = el("div", "insp-retry");
    row.append(el("span", "insp-retry-l", "Retry with"));
    const answered = r.run?.model ?? r.ran?.model ?? null;
    const picks = el("span", "insp-retry-m");
    picks.setAttribute("role", "group");
    picks.setAttribute("aria-label", "Send this request again, on this model");
    for (const c of choices.models) {
      const same = c.model === answered;
      const b = btn("insp-chip insp-retry-b" + (same ? " insp-retry-same" : ""), nick(c.model) ?? c.model, `${c.model} · ${c.slots.map((s) => SLOT[s] ?? s).join(", ")}${same ? " · answered this one" : ""}`);
      b.disabled = !!off;
      b.addEventListener("click", () => retry(r, c.model));
      picks.append(b);
    }
    row.append(picks);
    const note = off ? `Can't send it again: ${off}.` : r.method !== "GET" && r.method !== "HEAD" ? "Sends it again: what it writes is written again." : null;
    if (note) row.append(el("span", "insp-retry-n", note));
    return row;
  }

  function paintDetail(r) {
    detail.replaceChildren();
    if (!r) return;
    const head = el("div", `insp-head insp-${tone(r)}`);
    const dot = liveDot_();
    const titles = el("div", "insp-titles");
    titles.append(el("h3", "insp-title", titleOf(r)), el("span", "insp-route", `${r.method} ${r.path}`));
    const chipsEl = el("div", "insp-facts");
    const chip = (text, cls = "") => text && chipsEl.append(el("span", "insp-fact " + cls, text));
    chip(r.state === "pending" ? "pending" : r.status ? `HTTP ${r.status}` : "no answer", "insp-f-status");
    chip(ranModel(r) ? modelOf(r) : VIA[r.via]?.[0], ranModel(r) ? "insp-f-model" : "");
    if (r.pin) chip(`asked for ${nick(r.pin)}`, "insp-f-pin");
    const t = timeOf(r);
    if (t.calls) chip(`${t.calls} tool call${t.calls === 1 ? "" : "s"}`);
    if (r.run?.cost_usd != null && r.state !== "pending") chip(usd(r.run.cost_usd));
    chip(clockTime(r.at), "insp-f-quiet");
    head.append(dot, titles, chipsEl, el("span", "insp-clock insp-big", dur(elapsed(r))));
    detail.append(head, el("p", "insp-say", headline(r)));
    const again = retryRow(r);
    if (again) detail.append(again);

    const tabs = el("div", "insp-tabs");
    tabs.setAttribute("role", "tablist");
    for (const [id, label] of [["timeline", "Timeline"], ["request", "Request"], ["response", "Response"], ["numbers", "Numbers"]]) {
      const b = btn("insp-tab" + (tab === id ? " insp-on" : ""), label);
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(tab === id));
      b.addEventListener("click", () => {
        tab = id;
        render();
      });
      tabs.append(b);
    }
    detail.append(tabs);
    // Another request, or another tab: what is under the tabs fades in. Not on a repaint.
    const view = `${r.key}:${tab}`;
    const turned = view !== lastView;
    lastView = view;
    const pane = (node) => (turned && node.classList.add("insp-turn"), detail.append(node));
    if (tab === "timeline") pane(timeline(r));
    else if (tab === "numbers") pane(numbers(r));
    else if (tab === "request") {
      const text = r.body === undefined || r.body === null ? "(no body)" : pretty(redact(typeof r.body === "object" ? r.body : (parse(r.body) ?? r.body)));
      const box = codeBox(`${r.method} ${r.path}`, text);
      box.querySelector(".insp-code-h").append(copyBtn(curl(r), "Copy as cURL"));
      pane(box);
    } else pane(r.state === "pending" ? el("p", "insp-none", "Not answered yet.") : codeBox(r.status ? `HTTP ${r.status}` : "no answer", pretty(r.response)));
  }
  let lastView = "";
  let tail = true;
  detail.addEventListener("scroll", () => (tail = detail.scrollHeight - detail.scrollTop - detail.clientHeight < 8), { passive: true });

  function paint() {
    paintBar();
    if (minimized) return;
    const all = shown();
    const cur = current(all);
    const dock = docked();
    // Keep the reader's place: repainting must not scroll the pane they are reading, or drop focus.
    // Docked, a run still going on is followed: its newest step is kept in view as steps come in,
    // the way a log is tailed, until the reader scrolls up (and again once they are back at the
    // end). A finished request opens at its top.
    let top = detail.scrollTop;
    const ltop = list.scrollTop;
    const before = lastView;
    const hadFocus = list.contains(document.activeElement) && document.activeElement !== list;
    paintList(all, cur);
    if (dock) paintRail(all, cur);
    else railOn = null;
    paintDetail(cur);
    if (dock && cur) {
      if (before.split(":")[0] !== cur.key) (top = 0), (tail = true);
      if (cur.state === "pending" && tail) top = detail.scrollHeight;
    }
    if (compactQ.matches) {
      const i = cur ? all.findIndex((r) => r.key === cur.key) : -1;
      crumbPos.textContent = i >= 0 ? `${i + 1} of ${all.length}` : "";
      prevBtn.disabled = i <= 0;
      nextBtn.disabled = i < 0 || i >= all.length - 1;
    }
    detail.scrollTop = top;
    list.scrollTop = ltop;
    if (hadFocus) list.querySelector(".insp-sel")?.focus({ preventScroll: true });
  }

  // ---------- the log: a finished run in full, and what came before this page ----------
  const headers = () => ({ accept: "application/json", "x-ia-session": S.session?.() ?? "" });
  const get = async (url) => {
    try {
      const res = await fetch(url, { headers: headers(), credentials: "same-origin" });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  async function fetchRun(r) {
    if (!r.job) return;
    r.loading = true;
    const [run, act] = await Promise.all([get(`/_ia/jobs/${r.job}/run`), get("/_ia/activity?limit=40")]);
    if (run && Array.isArray(run.spans)) r.run = { ...run, access: r.run?.access };
    const item = act?.items?.find((i) => i.job?.id === r.job);
    if (item?.job?.trace) {
      r.trace = item.job.trace;
      r.created = item.job.created_at;
      if (r.run) r.run.access = item.job.access;
    }
    if (act?.admin && !admin) admin = true;
    r.loading = false;
    render();
  }
  let cleared = false;
  let loading = false;
  async function loadHistory(more = false) {
    if (loading) return;
    loading = true;
    const asked = scope;
    const body = await get(`/_ia/activity?limit=40${scope === "all" ? "&scope=all" : ""}${more && older ? "&before=" + older : ""}`);
    loading = false;
    if (!body || !Array.isArray(body.items) || asked !== scope) return;
    if (body.admin) admin = true;
    // In "mine", only what was sent before this page: its own requests are followed live.
    const items = body.items.map(fromLog).filter((r) => scope === "all" || r.at < PAGE_START - 50);
    history = more ? history.concat(items) : items;
    older = body.next;
    cleared = false;
    if (history.length) wake();
    render();
  }
  // The owner's view of everyone keeps up by itself.
  setInterval(() => {
    if (scope === "all" && !minimized && !document.hidden && !cleared) void loadHistory();
  }, 5000);

  // ---------- following the page's requests ----------
  let seq = 0;
  S.watch((type, d) => {
    if (type === "start") {
      wake();
      const from = d.pin ? retryFrom : null;
      retryFrom = null;
      live.push({ key: "l" + ++seq, id: d.id, live: true, mine: true, method: d.method, path: d.path, body: d.body, at: d.at, state: "pending", progress: null, run: null, trace: null, pin: d.pin ?? null, retryOf: from?.key ?? null });
      while (live.length > MAX_LIVE) live.shift();
      // A request sent again from here: open the new run in its place, from the start.
      if (from) {
        (selected = "l" + seq), (filter = "all"), (query = search.value = ""), (tab = "timeline");
      }
      // A new request takes the view unless the reader picked one that is still going on.
      const cur = live.find((r) => r.key === selected);
      if (!cur || cur.state !== "pending") selected = scope === "mine" && !query && filter === "all" ? null : selected;
    } else {
      const r = live.find((x) => x.id === d.id);
      if (!r) return;
      if (type === "progress") {
        r.progress = d.progress;
        if (d.job) r.job = d.job;
      } else {
        Object.assign(r, { state: "done", status: d.status, response: d.body, ran: d.ran, via: d.via ?? (d.ran ? "agent" : null), ms: d.ms, job: d.job ?? r.job });
        void fetchRun(r);
      }
    }
    render();
  });
  // The clocks and the open spans keep moving while something is out.
  setInterval(() => {
    if (live.some((r) => r.state === "pending")) render();
  }, 250);

  // Open on a run (the "full trace" link under an answer), or just open.
  function openOn(job) {
    const r = job ? entries().find((x) => x.job === job) : null;
    if (r) (selected = r.key), (filter = "all"), (query = search.value = ""), (tab = "timeline"), setDrill(true);
    if (minimized) setMin(false);
    else render();
    root.querySelector(".insp-sel")?.scrollIntoView({ block: "nearest" });
  }
  window.IA = { ...(window.IA ?? {}), inspector: { open: openOn, minimize: () => setMin(true) } };

  document.body.append(root);
  layout();
  paint();
  void loadHistory();
})();
