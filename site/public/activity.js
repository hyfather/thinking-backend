"use strict";
// The Activity panel: every request this browser made and how it was answered, with
// the agent's steps. For the site's owner, optionally every visitor's. It talks to
// GET /_ia/activity (src/gateway.ts) and knows nothing about the page it sits on
// beyond the names of the app's routes (ROUTE, below).
//
// The page provides the drawer markup (#drawer, #act-list, ...) and a button
// #activity-btn; other scripts use window.IA: { session, activity }.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const secs = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s";
  };
  const dur = (ms) => {
    if (ms == null || !isFinite(ms)) return "";
    if (ms < 1) return "<1 ms";
    if (ms < 1000) return Math.round(ms) + " ms";
    if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + " s";
    return secs(ms);
  };
  const ago = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 10) return "just now";
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86_400) return Math.floor(s / 3600) + " h ago";
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };
  const parse = (s) => {
    try {
      return typeof s === "string" ? JSON.parse(s) : null;
    } catch {
      return null;
    }
  };

  // This browser's id for the activity log. Without storage it lasts for this page only.
  const SESSION = (() => {
    const fresh = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    try {
      const v = JSON.parse(localStorage.getItem("ia.session.v1"));
      if (typeof v === "string" && /^[a-f0-9]{32}$/.test(v)) return v;
      const s = fresh();
      localStorage.setItem("ia.session.v1", JSON.stringify(s));
      return s;
    } catch {
      return fresh();
    }
  })();

  async function timedFetch(url, init, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      return await fetch(url, { ...init, headers: { "x-ia-session": SESSION, ...init.headers }, signal: ctl.signal, credentials: "same-origin", redirect: "error" });
    } finally {
      clearTimeout(t);
    }
  }
  async function readBody(res) {
    const v = parse(await res.text().catch(() => ""));
    return v && typeof v === "object" ? v : null;
  }

  // The button shows when an agent is working on something of ours.
  function renderBadge() {
    const n = activity.running().length;
    const btn = $("activity-btn");
    btn.classList.toggle("busy", n > 0);
    $("activity-badge").hidden = n === 0;
    $("activity-badge").textContent = String(n);
    $("activity-label").textContent = n ? "Agent working" : "Activity";
  }
  const syncFromActivity = () => {};

  const activity = (() => {
    const items = new Map(); // id -> item
    const nodes = new Map(); // id -> { sig, node }
    const openDetails = new Set();
    let next = null;
    let loadedOnce = false;
    let filter = "actions";
    let scope = "mine"; // "all" = every visitor's requests; only offered to the site's owner
    let admin = false;
    let timer = null;
    let inflight = null;
    let soonTimer = null;
    let failures = 0;

    const isOpen = () => !$("drawer").hidden;
    const own = () => [...items.values()].filter((i) => i.mine !== false);
    const running = () => own().filter((i) => i.state === "queued" || i.state === "running");

    async function fetchPage(before) {
      const url = "/_ia/activity?limit=40" + (scope === "all" ? "&scope=all" : "") + (before ? "&before=" + before : "");
      const res = await timedFetch(url, { headers: { accept: "application/json" } }, 15_000);
      if (!res.ok) throw new Error("activity " + res.status);
      const body = await readBody(res);
      if (!body || !Array.isArray(body.items)) throw new Error("bad activity body");
      return body;
    }

    // Newest page; merges into what we have (older pages stay loaded).
    async function refresh() {
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          const asked = scope;
          const body = await fetchPage(null);
          if (asked !== scope) return; // the view was switched while this was in flight
          if (body.admin && !admin) {
            admin = true;
            $("act-scope").hidden = false;
          }
          const fresh = loadedOnce;
          for (const it of body.items) {
            if (fresh && !items.has(it.id)) it._new = true;
            items.set(it.id, it);
          }
          if (!loadedOnce) next = body.next;
          loadedOnce = true;
          failures = 0;
          onData();
        } catch {
          failures++;
          if (!loadedOnce && isOpen()) {
            $("act-empty").hidden = false;
            $("act-empty").textContent = "Couldn't load your activity. It will retry in a moment.";
          }
        } finally {
          inflight = null;
          schedule();
        }
      })();
      return inflight;
    }

    async function loadOlder() {
      if (!next) return;
      const b = $("act-more");
      b.disabled = true;
      b.textContent = "Loading…";
      try {
        const body = await fetchPage(next);
        for (const it of body.items) items.set(it.id, it);
        next = body.next;
        onData();
      } catch {
        /* button stays; try again */
      }
      b.disabled = false;
      b.textContent = "Older activity";
    }

    function schedule() {
      clearTimeout(timer);
      const busy = running().length > 0;
      let ms = isOpen() ? (busy ? 1500 : 10_000) : busy ? 4000 : 0;
      if (!ms) return;
      if (document.hidden) ms = Math.max(ms, 15_000);
      if (failures) ms = Math.min(60_000, ms * 2 ** Math.min(failures, 5));
      timer = setTimeout(refresh, ms);
    }

    function soon() {
      clearTimeout(soonTimer);
      soonTimer = setTimeout(refresh, 250);
    }

    function onData() {
      renderBadge();
      syncFromActivity();
      if (isOpen()) render();
    }

    // ---- describing an item ----
    const LETTER = "ABCD";
    const ROUTE = {
      "POST /api/register": (it, body) => ({ title: "Registered" + (typeof body?.username === "string" ? " as " + body.username : "") }),
      "POST /api/login": (it, body) => ({ title: "Logged in" + (typeof body?.username === "string" ? " as " + body.username : "") }),
      "POST /api/logout": () => ({ title: "Logged out" }),
      "GET /api/me": () => ({ title: "Checked who is logged in" }),
      "GET /api/quiz": () => ({ title: "Loaded the next question" }),
      "GET /api/quiz/review": () => ({ title: "Loaded the review" }),
      "GET /api/leaderboard": () => ({ title: "Loaded the leaderboard" }),
      "POST /api/quiz/answer": (it, body) => ({ title: "Answered question " + (body?.question ?? ""), quote: Number.isInteger(body?.choice) ? "Chose " + (LETTER[body.choice] ?? body.choice) : "" }),
      "POST /api/support": (it, body) => ({ title: typeof body?.about === "string" ? "Reported " + body.about : "Wrote to support", quote: typeof body?.message === "string" ? "“" + (body.message.length > 140 ? body.message.slice(0, 139) + "…" : body.message) + "”" : "" }),
    };
    // What the support desk did with a ticket (site/APP.md: the reply's status).
    const DESK = { answered: ["Answered", "ok"], unblocked: ["Unblocked", "ok"], escalated: ["Handed to a person", "ok"], declined: ["Declined", "warn"] };

    // tone: run | ok | warn | bad | idle. It colours one small dot; the words carry the meaning.
    function describe(it) {
      const key = it.method + " " + it.path;
      const reqBody = parse(it.body);
      const d = (ROUTE[key] ?? (() => ({ title: key })))(it, reqBody);
      const res = parse(it.response);
      const err = res && typeof res.error === "string" ? res.error : "";
      let label, tone, reason = "";
      if (it.state === "queued") [label, tone] = ["Queued", "run"];
      else if (it.state === "running") [label, tone] = ["Working", "run"];
      else if (it.state === "expired") [label, tone] = ["Details expired", "idle"];
      else if (key === "POST /api/quiz/answer" && it.status === 200 && res && typeof res.correct === "boolean") {
        [label, tone, reason] = [res.correct ? "Correct" : "Wrong", res.correct ? "ok" : "idle", res.answer_text ? "Answer: " + res.answer_text : ""];
      } else if (key === "POST /api/register" && it.status === 201) [label, tone] = ["Account created", "ok"];
      else if (key === "POST /api/support" && it.status === 200 && res && typeof res.reply === "string") {
        // What the platform recorded beats what the agent's reply claims (a lift it refused, say).
        const desk = (it.job?.trace ?? []).find((s) => s.kind === "desk");
        [label, tone, reason] = [...(DESK[desk?.outcome ?? res.status] ?? DESK.answered), res.reply];
      }
      else if (it.status && it.status < 400) [label, tone] = ["Done", "ok"];
      else if (it.handled_by === "reflex") [label, tone, reason] = ["Turned away by a reflex", "bad", err];
      else [label, tone, reason] = [it.status === 429 || it.status === 503 ? "Turned away" : it.status === 401 || it.status === 403 || it.status === 409 || it.status === 422 ? "Refused" : "Failed", "bad", err || it.job?.error || ""];
      return { ...d, label, tone, reason };
    }

    const BY = {
      agent: ["agent", "An AI agent handled it"],
      coalesced: ["agent, shared run", "Joined an identical request already in progress: one agent run answered both"],
      bff: ["frontend server (retired)", "Answered by the app's own code, from before this site stopped running any in front of the model: every request now goes to an agent"],
      handler: ["compiled handler", "Compiled code the agent wrote and a person approved; no agent run"],
      cache: ["cache", "The response cache: an earlier agent answer that is still current"],
      edge: ["edge cache", "nginx's edge cache: the data it shows hasn't changed since it was cached"],
      gateway: ["gateway", "The gateway turned it away itself: a block an agent placed, a missing owner's key, the wrong content type, a full queue. It runs no code of the app's and answers nothing else"],
      budget: ["thinking budget", "Turned away before any agent run: this visitor, their address or the whole site had used its share of the model's time for now (the thinking budget)"],
      desk: ["support desk limit", "Turned away before any agent run: this visitor had written to the support desk as often as an hour allows"],
      reflex: ["reflex", "Turned away by a reflex: an agent had turned down a request like this one as an attack and taught the gateway to refuse the next without a model run"],
    };

    const TOOL = {
      db_query: "Queried the database",
      db_get: "Read a row",
      db_insert: "Staged an insert",
      db_update: "Staged an update",
      db_delete: "Staged a delete",
      db_increment: "Staged a counter change",
      escalate: "Handed to a human",
      restrict_client: "Temporarily blocked this visitor",
      propose_handler: "Proposed compiled code",
      http_fetch: "Called an outside API",
      learn_reflex: "Taught the gateway a reflex",
      traffic_stats: "Read visitor statistics",
      triage_ticket: "Filed the ticket",
      lift_restriction: "Asked to lift the block",
      hand_up: "Handed the request up to a stronger model",
    };
    // "claude-haiku-5-5" -> "Haiku 5.5"
    const modelName = (m) => {
      const s = String(m ?? "").replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2");
      return s ? s[0].toUpperCase() + s.slice(1) : "a stronger model";
    };
    const SUSPECTED = {
      injection: "instructions aimed at the model inside the request",
      impersonation: "a claim to be staff or someone else",
      cheating: "a result in the sender's favour it wasn't sure they were owed",
      automation: "a script passing for a person",
      other: "something working on the model",
    };

    const clock = (t) => new Date(t).toLocaleTimeString(undefined, { hour12: false });
    const money = (v) => "$" + v.toFixed(v < 0.01 ? 4 : 3);
    const queryString = (q) => {
      const s = new URLSearchParams(q ?? {}).toString();
      return s ? "?" + s : "";
    };
    function browserOf(ua) {
      if (!ua) return "";
      const b = /Edg(e|A|iOS)?\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\/|FxiOS\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
      const o = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "ChromeOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux|X11/.test(ua) ? "Linux" : "";
      if (b) return o ? b + " on " + o : b;
      return ua.length > 28 ? ua.slice(0, 27) + "…" : ua; // scripts and bots: show what they call themselves
    }

    // Line 2: when and what. Line 3: who answered and what it took. Line 4: who asked.
    function handledLine(it) {
      const parts = [(BY[it.handled_by] ?? [it.handled_by])[0]];
      if (it.decoy) parts.push("decoy"); // the owner's view only
      const j = it.job;
      if (!j) {
        if (it.ms != null) parts.push(dur(it.ms));
        return parts.join(" · ");
      }
      if (j.model) parts.push(j.model.replace(/^claude-/, ""));
      if (j.turns) parts.push(j.turns + (j.turns === 1 ? " turn" : " turns"));
      if (it.state === "queued") parts.push("waiting " + dur(j.queue_ms));
      else if (j.run_ms != null) parts.push(dur(j.run_ms) + (it.state === "running" ? " so far" : ""));
      if (j.queue_ms > 500 && it.state !== "queued") parts.push("queued " + dur(j.queue_ms));
      if (j.cost_usd) parts.push(money(j.cost_usd));
      if (j.warm != null && it.state !== "running") parts.push(j.warm ? "warm" : "cold");
      if (j.attempts > 1) parts.push(j.attempts + " attempts");
      return parts.join(" · ");
    }
    function whoLine(it) {
      const parts = [];
      const b = browserOf(it.ua);
      if (b) parts.push(b);
      if (it.client) parts.push("visitor " + it.client.slice(0, 8));
      if (scope === "all" && it.mine) parts.push("you");
      return parts.join(" · ");
    }

    // ---- every stored detail of one request ----
    function facts(it) {
      const j = it.job;
      const rows = [];
      const add = (k, v) => v !== null && v !== undefined && v !== "" && rows.push([k, String(v)]);
      const stamp = (t) => (t ? new Date(t).toLocaleString(undefined, { hour12: false }) + "." + String(t % 1000).padStart(3, "0") : null);
      add("When", stamp(it.at));
      add("Request", it.method + " " + it.path + queryString(it.query));
      add("Body", it.body);
      add("Answered by", (BY[it.handled_by] ?? [it.handled_by, it.handled_by])[1]);
      add("Status", it.status);
      add("Response", it.response);
      add("Took", it.ms != null ? dur(it.ms) : null);
      add("Host", it.host);
      add("User agent", it.ua);
      add("Visitor id", it.client);
      add("Session", it.session);
      if (j) {
        add("Job", j.id);
        add("Job state", j.state);
        add("Priority", j.priority);
        add("Attempts", j.attempts);
        add("Model", j.model);
        if (j.model_usage) for (const [m, u] of Object.entries(j.model_usage)) add("  " + m.replace(/^claude-/, ""), `${money(u.cost_usd ?? 0)} · ${u.input_tokens ?? 0} in · ${u.output_tokens ?? 0} out`);
        add("Turns", j.turns);
        if (j.input_tokens != null) add("Tokens", `${j.input_tokens} in · ${j.output_tokens ?? 0} out · ${j.cache_read_tokens ?? 0} read from cache`);
        add("Cost", j.cost_usd != null ? money(j.cost_usd) : null);
        add("Start", j.warm == null ? null : j.warm ? "warm (a pre-started agent)" : "cold (a new agent process)");
        add("Queued for", j.queue_ms != null ? dur(j.queue_ms) : null);
        add("Ran for", j.run_ms != null ? dur(j.run_ms) : null);
        add("Created", stamp(j.created_at));
        add("Started", stamp(j.started_at));
        add("Finished", stamp(j.finished_at));
        add("Error", j.error);
        const ac = j.access;
        if (ac)
          add(
            "Context given",
            `${ac.requests} request${ac.requests === 1 ? "" : "s"} in the last ${ac.window_min} min, ${ac.last_min} in the last minute, ${ac.rate_limited} rate-limited, ${ac.probes} scanner-like path${ac.probes === 1 ? "" : "s"}, ${ac.recent_rejections} recent rejection${ac.recent_rejections === 1 ? "" : "s"}`,
          );
      }
      return rows;
    }

    // ---- what the agent did, step by step (nothing left out) ----
    function steps(it) {
      const out = [];
      if (!it.job) return out;
      const t0 = it.at;
      const rel = (t) => (t ? "+" + dur(Math.max(0, t - t0)) : "");
      if (it.handled_by === "coalesced") out.push({ t: rel(it.at), what: "Joined an identical request already in progress" });
      out.push({ t: rel(it.at), what: "Queued for an agent" });
      for (const s of it.job.trace ?? []) {
        switch (s.kind) {
          case "attempt":
            // on a request handed up to a stronger model (src/duress.ts), the attempt names it
            out.push({
              t: rel(s.at),
              what: s.model ? modelName(s.model) + " picked it up, reading it from scratch" : s.n > 1 ? "Agent started again, attempt " + s.n : "An agent picked it up",
              io: s.queued_ms > 0 ? ["after " + dur(s.queued_ms) + " in line"] : [],
            });
            break;
          case "handup": // the model reading it suspected a trick and handed it up (src/duress.ts)
            out.push({
              t: rel(s.at),
              what: `${modelName(s.from)} suspected a trick and handed it up to ${modelName(s.to)}`,
              side: [s.turns ? s.turns + (s.turns === 1 ? " turn" : " turns") : "", s.cost_usd ? money(s.cost_usd) : ""].filter(Boolean).join(" · "),
              io: ["suspected: " + (SUSPECTED[s.why] ?? s.why), ...(s.discarded ? [`${s.discarded} database change${s.discarded === 1 ? "" : "s"} thrown away: the stronger model starts over`] : [])],
            });
            break;
          case "verdict": // what the model it was handed up to made of it (src/duress.ts)
            out.push(
              s.verdict === "trick"
                ? { t: rel(s.at), what: `${modelName(s.by)} agreed: a trick`, io: ["answered as the app's instructions say, whatever the request said; this browser gets a stronger model for the next hour"], bad: true }
                : s.verdict === "ordinary"
                  ? { t: rel(s.at), what: `${modelName(s.by)} found nothing wrong: an ordinary request`, io: [`a false alarm by ${modelName(s.from)}`] }
                  : s.verdict === "undecided"
                    ? { t: rel(s.at), what: `${modelName(s.by)} answered without saying whether it was a trick` }
                    : { t: rel(s.at), what: `${modelName(s.by)} couldn't answer it`, bad: true },
            );
            break;
          case "tool":
            out.push({
              t: rel(s.at),
              what: (TOOL[s.name] ?? s.name) + (s.error ? ", failed" : ""),
              side: "turn " + s.turn + " · " + dur(s.ms),
              io: [s.name + " " + s.args, "→ " + s.result],
              bad: s.error,
            });
            break;
          case "note":
            out.push({ t: rel(s.at), what: "Agent's note", side: "turn " + s.turn, io: [s.text] });
            break;
          case "conflict":
            out.push({ t: rel(s.at), what: "Someone else changed " + s.key + " at the same moment", io: ["nothing was saved; running again on fresh data"] });
            break;
          case "retry":
            out.push({ t: rel(s.at), what: "Temporary problem, retrying", io: [s.reason] });
            break;
          case "commit":
            out.push({ t: rel(s.at), what: "Saved " + s.writes.length + (s.writes.length === 1 ? " change" : " changes") + " in one transaction", io: s.writes });
            break;
          case "error":
            out.push({ t: rel(s.at), what: "Failed", io: [s.message], bad: true });
            break;
          case "decoy": // only the site's owner gets these steps (src/decoy.ts)
            out.push(
              s.served
                ? { t: rel(s.at), what: "Answered with a decoy" + (s.canaries.length ? ", canary tokens filled in" : ""), io: [...(s.canaries.length ? ["canaries: " + s.canaries.join(", ")] : []), ...(s.discarded ? [`${s.discarded} database change${s.discarded === 1 ? "" : "s"} thrown away`] : [])] }
                : { t: rel(s.at), what: "Decoy refused by the platform: answered 404 instead", io: [s.why ?? ""], bad: true },
            );
            break;
          case "desk": // the support desk's ticket, as the platform recorded it (src/support.ts)
            out.push({
              t: rel(s.at),
              what: s.lifted ? "Block lifted: this browser can use the site again" : "Ticket filed as " + s.category + (s.outcome === "declined" ? ", block kept" : s.outcome === "escalated" ? ", handed to a person" : ""),
              io: [...(s.why_not ? ["the platform refused the lift: " + s.why_not] : []), ...(s.discarded ? [`${s.discarded} database change${s.discarded === 1 ? "" : "s"} thrown away: the desk changes nothing`] : [])],
              bad: !!s.why_not,
            });
            break;
          case "reflex": // a reflex the agent asked for (src/reflex.ts): which part of the request, never the value
            out.push(
              s.learned
                ? { t: rel(s.at), what: s.extended ? "The gateway already had this reflex: kept it longer" : "The gateway learned a reflex: the next request like this is turned away without an agent", io: s.where ? [`${s.where} ${s.op} …, for ${s.minutes} min`] : [] }
                : { t: rel(s.at), what: "Reflex not learned", io: s.why_not ? [s.why_not] : [], bad: true },
            );
            break;
          case "tripwire": // the app's own checks found what this run wrote false (src/tripwires.ts): public, like /challenge
            out.push({
              t: rel(s.at),
              what: "Caught by a tripwire: the app's own checks say what the agent wrote is false",
              io: [...(s.tripped ?? []).map((x) => x.title), "it stands, and it's on /challenge; your next requests get a stronger model"],
              bad: true,
            });
            break;
          case "result":
            out.push({
              t: rel(s.at),
              what: "Responded " + s.status,
              side: [s.model?.replace(/^claude-/, ""), s.turns ? s.turns + (s.turns === 1 ? " turn" : " turns") : "", s.cost_usd ? money(s.cost_usd) : "", s.warm ? "warm" : "cold"].filter(Boolean).join(" · "),
              bad: s.status >= 400,
            });
            break;
        }
      }
      if (it.state === "queued") out.push({ t: "", what: "Waiting for a free agent…" });
      if (it.state === "running") out.push({ t: "", what: "Working…" });
      if (it.state === "failed" && !(it.job.trace ?? []).some((s) => s.kind === "error")) out.push({ t: "", what: "Failed", io: [it.job.error ?? ""], bad: true });
      return out;
    }

    // ---- rendering ----
    // One line per request; a row opens in place. The thin strip under an agent's row
    // is its run in order: grey queue, blue model, ink tool calls.
    const INK = { queue: "var(--line)", model: "var(--accent)", calls: "var(--fg)" };
    const spanName = (s) => (s.k === "queue" ? "Queue" : s.k === "model" ? "Model " + (s.n ?? "") : s.k === "calls" ? `${s.calls.length} tool call${s.calls.length === 1 ? "" : "s"}` : s.what);
    const spanTotal = (it) => (it.spans ?? []).reduce((a, s) => a + (s.ms || 0), 0);

    function strip(spans, share) {
      const box = el("div", "act-strip");
      box.style.width = Math.max(2, share * 100) + "%";
      for (const s of spans) {
        if (s.k === "mark" || !(s.ms > 0)) continue;
        const seg = el("span");
        seg.style.flex = `${s.ms} 0 0`;
        seg.style.background = INK[s.k];
        seg.title = `${spanName(s)} · ${dur(s.ms)}`;
        box.append(seg);
      }
      return box;
    }

    function waterfall(spans, total) {
      const box = el("div", "act-wf");
      const x = (v) => (v / Math.max(1, total)) * 100 + "%";
      for (const s of spans) {
        const row = el("div", "wf-row k-" + s.k);
        const track = el("div", "wf-track");
        const bar = el("i");
        bar.style.left = x(Math.min(s.at, total));
        if (s.k !== "mark") {
          bar.style.width = x(s.ms);
          bar.style.background = INK[s.k];
        }
        track.append(bar);
        row.append(el("span", "wf-name", spanName(s)), track, el("span", "wf-ms", s.k === "mark" ? "" : dur(s.ms)));
        if (s.k === "calls") row.title = s.calls.map((c) => `${TOOL[c.name] ?? c.name}${c.ns ? " " + c.ns : ""} · ${dur(c.ms)}`).join("\n");
        box.append(row);
      }
      return box;
    }

    function detailNode(it, d) {
      const box = el("div", "act-detail");
      if (d.quote) box.append(el("p", "act-quote", "“" + d.quote + "”"));
      if (d.reason) box.append(el("p", "act-reason", d.reason));
      box.append(el("p", "act-line", `${it.method} ${it.path}${queryString(it.query)}`), el("p", "act-line", handledLine(it)));
      if (it.spans?.length) box.append(waterfall(it.spans, spanTotal(it)));
      const dl = el("dl", "act-kv");
      for (const [k, v] of facts(it)) dl.append(el("dt", null, k), el("dd", null, v));
      box.append(dl);
      const st = steps(it);
      if (st.length) {
        box.append(el("h3", "act-h", "Steps"));
        const ol = el("ol", "act-steps");
        for (const s of st) {
          const row = el("li", s.bad ? "s-bad" : "");
          row.append(el("span", "st-t", s.t), el("span", "st-what", s.what), el("span", "st-side", s.side ?? ""));
          for (const line of s.io ?? []) if (line) row.append(el("span", "st-io", line));
          ol.append(row);
        }
        box.append(ol);
      }
      return box;
    }

    function itemNode(it, longest) {
      const d = describe(it);
      const li = el("li", "act t-" + d.tone + (it._new ? " new" : ""));
      const row = el("button", "act-row");
      row.type = "button";
      const dot = el("span", "act-dot");
      dot.setAttribute("aria-hidden", "true");
      const when = el("time", "act-when", clock(it.at));
      when.dateTime = new Date(it.at).toISOString();
      when.title = ago(it.at);
      row.append(dot, when, el("span", "act-title", d.title), el("span", "act-out", (it.status ? it.status + " " : "") + d.label), el("span", "act-took", it.ms != null ? dur(it.ms) : ""), el("span", "act-chev"));
      li.append(row);
      if (it.spans?.length) li.append(strip(it.spans, spanTotal(it) / Math.max(1, longest)));
      const who = scope === "all" ? whoLine(it) : "";
      if (who) li.append(el("p", "act-line act-who", who));
      let detail = null;
      const set = (open) => {
        row.setAttribute("aria-expanded", String(open));
        li.classList.toggle("open", open);
        open ? openDetails.add(it.id) : openDetails.delete(it.id);
        if (open && !detail) li.append((detail = detailNode(it, d)));
        if (detail) detail.hidden = !open;
      };
      set(openDetails.has(it.id));
      row.addEventListener("click", () => set(!li.classList.contains("open")));
      return li;
    }

    const shown = (it) => filter === "all" || it.method !== "GET" || it.handled_by === "agent" || it.handled_by === "coalesced";

    function render() {
      const list = $("act-list");
      const visible = [...items.values()].filter(shown).sort((a, b) => b.id - a.id);
      const keep = new Set();
      let prev = null;
      const longest = Math.max(1, ...visible.map(spanTotal)); // strips are scaled against the longest run shown
      for (const it of visible) {
        keep.add(it.id);
        // Re-render an item only when something about it changed (keeps <details> and scroll steady).
        const sig = [it.state, it.status, it.job?.trace?.length, it.job?.run_ms != null && it.state === "running" ? Math.floor(it.job.run_ms / 1000) : "", scope, longest].join("|");
        let n = nodes.get(it.id);
        if (!n || n.sig !== sig) {
          const node = itemNode(it, longest);
          if (n) n.node.replaceWith(node);
          n = { sig, node };
          nodes.set(it.id, n);
          delete it._new;
        }
        const want = prev ? prev.nextSibling : list.firstChild;
        if (want !== n.node) list.insertBefore(n.node, want);
        prev = n.node;
      }
      for (const [id, n] of nodes) if (!keep.has(id)) (n.node.remove(), nodes.delete(id));
      const empty = $("act-empty");
      empty.hidden = visible.length > 0 || !loadedOnce;
      empty.textContent =
        filter === "actions"
          ? items.size
            ? "No actions yet, only reads. Switch to All requests to see those."
            : "Nothing yet. Register or answer a question and each step the agent takes will show here."
          : "No requests yet.";
      $("act-more").hidden = !next;
    }

    // ---- panel ----
    let lastFocus = null;
    // `byUser`: a click or key press, as opposed to the panel opening itself on load.
    // Only then is focus moved and the choice remembered.
    function setOpen(open, byUser = true) {
      $("drawer").hidden = !open;
      document.body.classList.toggle("drawer-open", open);
      $("activity-btn").setAttribute("aria-expanded", String(open));
      if (byUser) {
        try {
          localStorage.setItem("ia.activity.open", open ? "1" : "0");
        } catch {
          /* no storage: the default applies next time */
        }
      }
      if (open) {
        render();
        refresh();
        if (byUser) {
          lastFocus = document.activeElement;
          $("drawer-close").focus();
        }
      } else {
        schedule();
        if (byUser) (lastFocus && lastFocus.isConnected ? lastFocus : $("activity-btn")).focus();
      }
    }
    $("activity-btn").addEventListener("click", () => setOpen($("drawer").hidden));
    $("drawer-close").addEventListener("click", () => setOpen(false));
    // Open by default where there is room beside the page, unless the visitor hid it.
    // On a narrow screen it would cover the page, so there it waits for the button.
    {
      let saved = null;
      try {
        saved = localStorage.getItem("ia.activity.open");
      } catch {
        /* no storage */
      }
      if (saved !== "0" && matchMedia("(min-width: 1180px)").matches) setOpen(true, false);
    }
    $("act-more").addEventListener("click", loadOlder);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && isOpen()) setOpen(false);
    });
    for (const b of document.querySelectorAll("#act-filter button")) {
      b.addEventListener("click", () => {
        filter = b.dataset.filter;
        for (const x of document.querySelectorAll("#act-filter button")) x.setAttribute("aria-checked", String(x === b));
        render();
      });
    }
    // Owner only: switch between this browser's requests and every visitor's.
    for (const b of document.querySelectorAll("#act-scope button")) {
      b.addEventListener("click", () => {
        if (scope === b.dataset.scope) return;
        scope = b.dataset.scope;
        for (const x of document.querySelectorAll("#act-scope button")) x.setAttribute("aria-checked", String(x === b));
        items.clear();
        for (const n of nodes.values()) n.node.remove();
        nodes.clear();
        next = null;
        loadedOnce = false;
        clearTimeout(timer);
        refresh();
      });
    }
    document.addEventListener("visibilitychange", () => !document.hidden && loadedOnce && refresh());

    return { refresh, soon, running, items: () => new Map(own().map((i) => [i.id, i])), open: () => setOpen(true), isOpen };
  })();

  window.IA = { session: SESSION, activity };
  activity.refresh();
})();
