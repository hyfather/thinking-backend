"use strict";
// A request to the model-served backend, and what it is doing while you wait. Shared by the quiz
// (quiz.js, desk.js through it) and /challenge. Provides window.IAStatus:
//
//   api(path, opts, onProgress) -> { status, body, ran, via }
//     One request through the 202-then-poll protocol. A request a model has to read comes back
//     202 {status: "pending", poll, progress}; `progress` (src/progress.ts) says who has it and
//     what it has done so far. Each poll sends back the `v` it last saw (?seen=), and the gateway
//     answers as soon as there is something new, so every step reaches the page as it happens.
//     `ran`: the model that answered, from the x-ia-* headers; `via`: which layer answered
//     (x-ia-path: agent, bff, cache, reflex, blocked, budget...).
//
//   create({ what }) -> { el, sending(), progress(p), done(result), fail(text), clear() }
//     A small live panel for one request: a headline with a running clock, a rail of the stages
//     it has been through (sent, in line, reading, working, handed up, answered) and the steps
//     in words. When the answer comes it settles into one line saying who answered and how.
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
  // The Activity panel's id for this browser (activity.js), when there is one: requests from any
  // page then show up there.
  const session = () => {
    if (window.IA?.session) return window.IA.session;
    try {
      const v = JSON.parse(localStorage.getItem("ia.session.v1"));
      return typeof v === "string" && /^[a-f0-9]{32}$/.test(v) ? v : "";
    } catch {
      return "";
    }
  };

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

  async function api(path, opts = {}, onProgress) {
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
          onProgress?.(body.progress ?? { stage: body.state === "running" ? "reading" : "queued", title: body.state === "running" ? "A model is reading your request" : "Waiting for a free agent", steps: [] });
          window.IA?.activity?.soon?.();
          continue;
        }
        if (via || ![408, 425, 429, 500, 502, 503, 504].includes(res.status)) {
          if (init.method !== "GET") window.IA?.activity?.soon?.();
          // The backend is turning this browser away, and says whether it may appeal (desk.js).
          if (res.status === 403 && body && "appeal" in body) window.IA?.desk?.blocked?.(body);
          return { status: res.status, body: body ?? {}, ran: ranOf(res), via: via ?? null, headers: res.headers };
        }
      }
      if (++failures > 5) break;
      await sleep(Math.min(15_000, 800 * 2 ** (failures - 1)));
    }
    return { status: 0, body: {}, ran: null, via: null, headers: null };
  }

  // ---------- the panel ----------
  // The stages a request can go through, in order. "handed_up" only shows once it has happened.
  const RAIL = [
    ["sent", "Sent"],
    ["queued", "In line"],
    ["reading", "Reading"],
    ["working", "Working"],
    ["handed_up", "Handed up"],
    ["done", "Answered"],
  ];
  const RANK = { sent: 0, queued: 1, retrying: 1, reading: 2, working: 3, saving: 3, handed_up: 4, done: 5 };
  const secs = (ms) => (ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)) + " s";

  function create(o = {}) {
    const root = el("div", "rs");
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");
    const head = el("div", "rs-head");
    const dot = el("span", "rs-dot");
    dot.setAttribute("aria-hidden", "true");
    const title = el("span", "rs-title");
    const clock = el("span", "rs-clock");
    clock.setAttribute("aria-hidden", "true");
    head.append(dot, title, clock);
    const rail = el("ol", "rs-rail");
    rail.setAttribute("aria-hidden", "true");
    const steps = el("ol", "rs-steps");
    const foot = el("div", "rs-foot");
    root.append(head, rail, steps, foot);

    let t0 = 0, timer = null, reached = -1, handedUp = false, stage = "sent", shown = 0, seenModel = null;
    const tick = () => (clock.textContent = t0 ? secs(Date.now() - t0) : "");
    let modelless = false; // answered with no model run: the stops between sent and answered never happened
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
    const addStep = (at, text, kind) => {
      const li = el("li", "rs-step rs-" + kind);
      li.append(el("span", "rs-at", at == null ? "" : secs(at)), el("span", "rs-text", text));
      steps.append(li);
    };
    const setStage = (s, text) => {
      stage = s;
      root.dataset.stage = s;
      reached = Math.max(reached, RANK[s] ?? 0);
      title.textContent = text;
      drawRail(s);
    };

    const api = {
      el: root,
      sending() {
        t0 = Date.now();
        handedUp = false;
        modelless = false;
        reached = -1;
        seenModel = null;
        shown = 0;
        steps.replaceChildren();
        foot.replaceChildren();
        root.className = "rs rs-live";
        setStage("sent", `Sending your request${o.what ? ` to ${o.what}` : ""}…`);
        addStep(0, "Sent to the backend", "sent");
        clearInterval(timer);
        timer = setInterval(tick, 100);
        tick();
      },
      progress(p) {
        if (!p) return;
        if (p.model) seenModel = p.engine === "mock" ? `${prettyModel(p.model)} (mock)` : prettyModel(p.model);
        if (p.stage === "handed_up" || p.steps?.some((s) => s.stage === "handed_up")) handedUp = true;
        setStage(p.stage ?? "reading", p.title ?? "");
        root.classList.toggle("rs-up", handedUp);
        // Steps only ever grow on the page: a run whose steps are hidden partway doesn't take
        // back what was shown.
        const list = p.steps ?? [];
        for (const s of list.slice(Math.min(shown, list.length))) addStep(s.at_ms, s.text, s.stage);
        shown = Math.max(shown, list.length);
      },
      // { status, ran, via, verdict: "ok" | "no" | "warn", text }
      done(r) {
        clearInterval(timer);
        tick();
        const verdict = r.verdict ?? (r.status >= 200 && r.status < 400 ? "ok" : "no");
        if (r.ran?.handedUp) handedUp = true;
        modelless = !r.ran && reached <= 0;
        root.className = "rs rs-settled rs-" + verdict + (handedUp || r.ran?.handedUp ? " rs-up" : "");
        setStage("done", r.text ?? "");
        const who = api.who(r.ran);
        const line =
          r.via === "reflex"
            ? "The gateway turned it away by itself, in under a millisecond: a reflex the model taught it after turning down the same thing before. No model ran."
            : r.via === "blocked"
              ? "The gateway turned it away before any model saw it: this browser is blocked for a while."
              : r.via === "budget"
                ? "The gateway turned it away: the site has spent its share of model time for now."
                : r.via === "bff" || r.via === "cache" || r.via === "handler"
                  ? "Answered by the app's own code; no model was needed."
                  : who
                    ? `${who} wrote the response`
                    : null;
        if (line) addStep(t0 ? Date.now() - t0 : null, line, "answer");
        const bits = [r.status ? `HTTP ${r.status}` : null, r.ran?.ms != null ? `model run ${secs(r.ran.ms)}` : null, r.ran?.turns ? `${r.ran.turns} turn${r.ran.turns === 1 ? "" : "s"}` : null].filter(Boolean);
        foot.replaceChildren(el("span", "rs-meta", bits.join(" · ")));
        // Settled, the steps fold away behind a toggle (open from the start when asked to).
        const n = steps.children.length;
        if (n) {
          const t = el("button", "rs-link", "");
          t.type = "button";
          const set = (open) => {
            root.classList.toggle("rs-open", open);
            t.textContent = open ? "hide the steps" : `show the ${n} steps`;
            t.setAttribute("aria-expanded", String(open));
          };
          t.addEventListener("click", () => set(!root.classList.contains("rs-open")));
          set(!!o.open);
          foot.append(t);
        }
        if (window.IA?.activity?.open && r.ran) {
          const b = el("button", "rs-link", "see what it did");
          b.type = "button";
          b.addEventListener("click", () => window.IA.activity.open());
          foot.append(b);
        }
      },
      fail(text) {
        clearInterval(timer);
        tick();
        root.className = "rs rs-settled rs-warn";
        setStage(stage, text);
      },
      clear() {
        clearInterval(timer);
        t0 = 0;
        root.className = "rs";
        steps.replaceChildren();
        foot.replaceChildren();
        title.textContent = clock.textContent = "";
      },
      get stage() {
        return stage;
      },
      // The model that answered: from the response's headers, or (the mock engine stands in for
      // whichever model a real run would get) the one the progress named.
      who(ran) {
        if (!ran) return null;
        return ran.engine === "mock" ? (seenModel ?? "The mock engine") : prettyModel(ran.model);
      },
    };
    return api;
  }

  window.IAStatus = { api, create, prettyModel, ranOf };
})();
