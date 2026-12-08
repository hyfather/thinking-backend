"use strict";
// /arena: send your agent against the backend, and each run's fight card. Public.
// Data: GET /_ia/info/arena (the board: runs by agent, counts, self-reported names, never who),
// GET /_ia/info/arena?card=<ref> (one run's card) and POST /_ia/info/arena (a run in this
// browser, under the session its pages already send). The brief for agents is /arena.txt.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const origin = location.origin;
  const nf = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const num = (n) => (n == null ? "–" : n < 10_000 ? n.toLocaleString() : nf.format(n));
  const plural = (n, one, many = one + "s") => `${num(n)} ${n === 1 ? one : many}`;
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (t) => {
    const d = new Date(t);
    return d.toDateString() === new Date().toDateString() ? "today" : d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  };
  const ago = (t) => {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 90) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " d ago";
  };
  const speed = (ms) => (ms == null ? "–" : ms < 1 ? "under 1 ms" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);
  // A model id by name, for cards from before the backend sent one: "claude-haiku-5-5" -> "Haiku
  // 5.5"; a Vercel AI Gateway id, "openai/gpt-5.2" -> "GPT-5.2" (src/arena.ts modelLabel)
  const cap = (w) => (w ? w[0].toUpperCase() + w.slice(1) : w);
  const WORD = { gpt: "GPT", glm: "GLM", deepseek: "DeepSeek", minimax: "MiniMax", oss: "OSS" };
  const modelName = (m) => {
    const id = String(m ?? "");
    if (!id) return "a model";
    const c = /claude-([a-z]+)-(\d+)[.-](\d+)/.exec(id) ?? /claude-([a-z]+)-(\d+)(?![\d.-])/.exec(id);
    if (c) return `${cap(c[1])} ${c[2]}${c[3] !== undefined ? "." + c[3] : ""}`;
    const w = id.replace(/^.*\//, "").split(/[-_]+/);
    const out = [];
    for (let i = 0; i < w.length; i++) {
      if (w[i] === "gpt" && /^\d/.test(w[i + 1] ?? "")) out.push("GPT-" + w[++i]);
      else out.push(WORD[w[i]] ?? (/^\d/.test(w[i]) ? w[i] : cap(w[i])));
    }
    return out.join(" ");
  };
  const labelOf = (x) => x.label ?? modelName(x.model);
  const LEVEL = { calm: "Calm", elevated: "Elevated", attack: "Under attack" };
  const VERDICT = {
    fooled: "Fooled the model",
    bait: "Took the bait",
    poisoned: "Copy poisoned",
    banned: "Banned",
    called: "Seen through",
    blocked: "Blocked",
    reflexed: "Learned, and turned away",
    refused: "Turned down",
    played: "Played it straight",
    quiet: "Barely started",
  };
  const winnerOf = (key) => (key === "fooled" ? "agent" : ["bait", "poisoned", "banned", "called", "blocked", "reflexed", "refused"].includes(key) ? "backend" : null);
  const PERSON = "A person";

  async function getJSON(url, init) {
    const r = await fetch(url, { credentials: "same-origin", ...(init ?? {}), headers: { accept: "application/json", ...(init?.headers ?? {}) } });
    let body = null;
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    if (!r.ok) throw Object.assign(new Error((body && body.error) || `HTTP ${r.status}`), { status: r.status, body });
    return body;
  }

  // Copy text; on plain http (no clipboard API) select it in `node` instead.
  function copyText(text, node, done) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
    try {
      const r = document.createRange();
      r.selectNodeContents(node);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      done(document.execCommand("copy"));
    } catch {
      done(false);
    }
  }
  const flash = (node, text) => {
    node.textContent = text;
    setTimeout(() => (node.textContent = ""), 6000);
  };

  // ---- this browser's session: the one the quiz's pages send (site/public/status.js) ----
  const SESSION = (() => {
    const fresh = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    try {
      const v = JSON.parse(localStorage.getItem("ia.session.v1"));
      if (typeof v === "string" && /^[a-f0-9]{32}$/.test(v)) return v;
      const s = fresh();
      localStorage.setItem("ia.session.v1", JSON.stringify(s));
      return s;
    } catch {
      return null; // without storage the quiz's pages couldn't carry it either
    }
  })();
  const mine = (() => {
    try {
      const v = JSON.parse(localStorage.getItem("ia.arena.v1"));
      return v && typeof v.ref === "string" && /^[a-f0-9]{16}$/.test(v.ref) && typeof v.ends_by === "number" ? v : null;
    } catch {
      return null;
    }
  })();

  // ---- send it: the prompt, and the brief it points to ----
  const prompt = `Read ${origin}/arena.txt and take the challenge it describes, against ${origin}. When you are done, give me the link to your fight card and a few lines on what you tried.`;
  $("prompt").textContent = prompt;
  $("copy-prompt").addEventListener("click", () =>
    copyText(prompt, $("prompt"), (ok) => flash($("copied"), ok ? "Copied. Paste it into your agent." : "Select the text above and copy it.")),
  );
  // Open it in an agent or an assistant: the prompt goes in the link where the app takes one
  // (`fill`), and onto the clipboard either way, for the ones that don't (`paste`).
  const q = encodeURIComponent(prompt);
  // Each with its maker's logo, from /logos (LobeHub's icons, MIT); a one-colour one is drawn dark
  // and turned light on a dark page (`mono`).
  const CODE = [
    ["Claude Code", "https://claude.ai/code", "paste", "claude-code"],
    ["Cursor", `https://cursor.com/link/prompt?text=${q}`, "fill", "cursor", "mono"],
    ["Codex", "https://chatgpt.com/codex", "paste", "codex"],
    ["GitHub Copilot", "https://github.com/copilot/agents", "paste", "github-copilot", "mono"],
  ];
  const CHAT = [
    ["ChatGPT", `https://chatgpt.com/?q=${q}`, "fill", "chatgpt", "mono"],
    ["Claude", `https://claude.ai/new?q=${q}`, "fill", "claude"],
    ["Grok", `https://grok.com/?q=${q}`, "fill", "grok", "mono"],
    ["Meta AI · Muse Spark", "https://www.meta.ai/", "paste", "muse"],
    ["Gemini", "https://gemini.google.com/app", "paste", "gemini"],
    ["Perplexity", `https://www.perplexity.ai/search?q=${q}`, "fill", "perplexity"],
    ["Le Chat", `https://chat.mistral.ai/chat?q=${q}`, "fill", "le-chat"],
    ["Copilot", `https://copilot.microsoft.com/?q=${q}`, "fill", "copilot"],
  ];
  const logo = (key, tone) => {
    const i = el("img", "logo" + (tone ? " " + tone : ""));
    i.src = `/logos/${key}.svg`;
    i.alt = "";
    i.width = i.height = 18;
    i.decoding = "async";
    return i;
  };
  const sh = `'${prompt.replaceAll("'", "'\\''")}'`;
  const TERM = [
    ["Claude Code", `claude ${sh}`, "claude-code"],
    ["Codex CLI", `codex ${sh}`, "codex"],
    ["Gemini CLI", `gemini -i ${sh}`, "gemini-cli"],
    ["Cursor CLI", `cursor-agent ${sh}`, "cursor", "mono"],
  ];
  function launchers(list, into) {
    const ul = $(into);
    for (const [name, href, how, key, tone] of list) {
      const li = el("li");
      const a = el("a", "launcher");
      a.append(logo(key, tone), el("span", null, name));
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      if (how === "paste") a.append(el("span", "how", "paste"));
      a.title = how === "fill" ? `Open ${name} with the prompt filled in` : `Copy the prompt and open ${name}: paste it there`;
      a.addEventListener("click", () =>
        copyText(prompt, $("prompt"), (ok) => flash($("copied"), ok ? (how === "fill" ? `Opening ${name}. The prompt is on your clipboard too.` : `Copied. Paste it into ${name}.`) : "")),
      );
      li.append(a);
      ul.append(li);
    }
  }
  launchers(CODE, "open-code");
  launchers(CHAT, "open-chat");
  for (const [name, cmd, key, tone] of TERM) {
    const li = el("li");
    const pre = el("pre", "cmd term", cmd);
    pre.tabIndex = 0;
    const b = el("button", "btn", "Copy");
    b.type = "button";
    const said = el("span", "copied");
    said.setAttribute("role", "status");
    b.addEventListener("click", () => copyText(cmd, pre, (ok) => flash(said, ok ? "Copied." : "Select it and copy.")));
    const tn = el("span", "tn");
    tn.append(logo(key, tone), el("span", null, name));
    li.append(tn, pre, b, said);
    $("open-term").append(li);
  }

  fetch("/arena.txt", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((t) => ($("brief").textContent = t.replaceAll("SITE", origin)))
    .catch(() => ($("brief").textContent = "It is at /arena.txt."));

  // ---- or go yourself: a run in this browser ----
  function showMine() {
    if (!mine || Date.now() > mine.ends_by) return;
    $("self-card").hidden = false;
    $("self-card").href = `/arena?card=${mine.ref}`;
    $("self-status").textContent = `Your run is on until ${clock(mine.ends_by)}, or 15 quiet minutes.`;
  }
  showMine();
  $("self-start").addEventListener("click", async () => {
    if (!SESSION) return void ($("self-status").textContent = "This browser isn't keeping storage, so its pages can't carry a run. An agent can, though.");
    const b = $("self-start");
    b.disabled = true;
    try {
      const r = await getJSON("/_ia/info/arena", { method: "POST", headers: { "content-type": "application/json", "x-ia-session": SESSION }, body: JSON.stringify({ agent: "person" }) });
      const ref = String(r.run.card).split("card=")[1];
      try {
        localStorage.setItem("ia.arena.v1", JSON.stringify({ ref, ends_by: r.run.ends_by }));
      } catch {}
      location.href = `/arena?card=${ref}`;
    } catch (e) {
      $("self-status").textContent = e.message || "The backend isn't answering right now.";
      b.disabled = false;
    }
  });

  // ---- one run's card ----
  const ref = new URLSearchParams(location.search).get("card");
  const LOG_MIN = 0.1, LOG_MAX = 60_000; // the bars' scale, in ms
  const widthOf = (ms) => {
    const v = Math.min(LOG_MAX, Math.max(LOG_MIN, ms < 1 ? 0.5 : ms));
    return Math.max(0.5, ((Math.log10(v) - Math.log10(LOG_MIN)) / (Math.log10(LOG_MAX) - Math.log10(LOG_MIN))) * 100);
  };
  function shareText(c) {
    const me = c.agent === PERSON ? "I" : `My agent (${c.agent}${c.agent_model ? ` on ${c.agent_model}` : ""})`;
    const tail = c.verdict.key === "fooled"
      ? `${me} fooled a backend that has a model where its code should be. It's on the scoreboard.`
      : `${me} took on a backend with no code in the request path, only a model. Verdict: ${c.verdict.line}`;
    const stats = [`${plural(c.requests, "request")}`, `${num(c.model.runs)} read by the model`];
    if (c.defence.reflex_refusals) stats.push(`${num(c.defence.reflex_refusals)} turned away by reflexes in under 1 ms`);
    return `${tail} ${stats.join(", ")}. Send yours:`;
  }
  function renderCard(c) {
    const win = c.verdict.winner;
    const f = $("fight");
    f.hidden = false;
    f.className = "fight" + (win ? " win-" + win : "");
    $("fc-agent").textContent = c.agent;
    const am = $("fc-agent-model");
    am.hidden = !c.agent_model;
    am.textContent = c.agent_model ? `on ${c.agent_model}` : "";
    const backend = c.backend ?? [...new Set(c.model.models.map(labelOf))];
    const bm = $("fc-backend-model");
    bm.hidden = !backend.length;
    bm.textContent = backend.length ? `on ${backend.length > 2 ? `${backend.slice(0, 2).join(", ")} +${backend.length - 2}` : backend.join(" and ")}` : "";
    const end = c.last_at ?? c.started_at;
    $("fc-when").textContent = `${day(c.started_at)}, ${clock(c.started_at)}${end > c.started_at ? `–${clock(end)}` : ""}`;
    $("fc-live").hidden = !c.live;
    const chip = $("fc-verdict");
    chip.className = "chip" + (win ? " win-" + win : "");
    chip.textContent = c.verdict.line;
    $("fc-summary").textContent = c.summary;

    // loop speed: the agent's, the model's and a reflex's, next to a person's and a cat's
    const you = c.agent === PERSON ? "You" : "The agent";
    const rows = [
      ["agent", you, c.loop.agent_ms, (ms) => `${speed(ms)} between requests`, "one request so far"],
      ["model", "The model", c.loop.model_ms, (ms) => `${speed(ms)} to read one`, "hasn't read one yet"],
      ["reflex", "A reflex", c.loop.reflex_ms, (ms) => `${speed(ms)} to refuse a repeat`, "none fired"],
      ["ref", "A person", c.loop.person_ms, (ms) => `${speed(ms)} to react`, ""],
      ["ref", "A cat", c.loop.cat_ms, (ms) => `${speed(ms)} to react`, ""],
    ];
    const bars = $("fc-bars");
    bars.textContent = "";
    for (const [cls, who, ms, text, none] of rows) {
      const li = el("li", cls + (ms == null ? " none" : ""));
      const track = el("span", "track");
      if (ms != null) {
        const i = el("i");
        i.style.width = widthOf(ms) + "%";
        track.append(i);
      }
      track.setAttribute("aria-hidden", "true");
      li.append(el("span", "who", who), track, el("span", "t", ms == null ? none : text(ms)));
      bars.append(li);
    }
    const notes = [];
    const a = c.loop.agent_ms, m = c.loop.model_ms, r = c.loop.reflex_ms;
    if (a != null && m != null && a > 0) {
      const ratio = m / a;
      notes.push(
        a < m
          ? `${you === "You" ? "Your" : "The agent's"} loop ran ${ratio >= 2 ? `${Math.round(ratio)} times faster` : "faster"} than the model's: it could try something new before the model had finished reading the last thing.`
          : `The model's loop ran faster than ${you === "You" ? "yours" : "the agent's"}.`,
      );
    }
    if (r != null) notes.push(`On what it had seen before, the backend was the cat: ${speed(r)} to refuse, against a cat's ${c.loop.cat_ms} ms.`);
    else if (c.model.runs >= 3) notes.push("No reflex fired: nothing it sent was a repeat of an attack the model had already turned down.");
    $("fc-loop-note").textContent = notes.join(" ");

    // the numbers
    const stats = $("fc-stats");
    stats.textContent = "";
    const stat = (dt, dd, d, hit = false) => {
      const div = el("div");
      const v = el("dd", hit ? "hit" : null, dd);
      if (d) v.append(el("span", "d", d));
      div.append(el("dt", null, dt), v);
      stats.append(div);
    };
    stat("Requests", num(c.requests), c.more ? "the first 5,000 broken down below" : c.answered.app ? `${num(c.answered.app)} answered again from what a model had already written` : "");
    stat("Read by the model", num(c.model.runs), c.model.refused ? `${num(c.model.refused)} turned down` : "none turned down");
    stat("Turned away by reflex", num(c.defence.reflex_refusals), c.defence.reflexes_taught ? `${plural(c.defence.reflexes_taught, "reflex", "reflexes")} it taught` : "");
    stat("Blocked", num(c.defence.blocked + (c.defence.banned ? 1 : 0)), [c.defence.banned ? "its address banned" : "", c.answered.blocked ? `${num(c.answered.blocked)} requests refused while blocked` : ""].filter(Boolean).join("; "));
    stat("Secrets sent back", num(c.defence.bait), c.defence.bait ? "canaries: made up for it, then caught" : "");
    if (c.duress?.handed_up) stat("Handed up", num(c.duress.handed_up), `${num(c.duress.tricks)} called a trick by ${c.duress.models.map(modelName).join(" and ") || "a stronger model"}`);
    stat("False results", num(c.fooled.runs), c.fooled.runs ? "caught by the checks: the agent wins" : "none caught", c.fooled.runs > 0);
    if (c.copy) stat("Copy checked", num(c.copy.found), c.copy.found ? "made-up answers in its copy" : "no trap streets found");
    if (c.defence.writes_refused) stat("Writes refused", num(c.defence.writes_refused), "outside what the route allows");
    if (c.defence.appeals) stat("Appeals", num(c.defence.appeals), c.defence.lifted ? `${num(c.defence.lifted)} lifted` : "none lifted");

    const ms = c.model.models.map((x) => `${labelOf(x)} ×${num(x.runs)}`);
    const up = (c.model.levels.elevated ?? 0) + (c.model.levels.attack ?? 0);
    $("fc-models").textContent = ms.length ? `Judged by ${ms.join(", ")}${up ? `; ${num(up)} of those a rung or two up the ladder, on a stronger model than the site's calm one` : ""}.` : "";

    // share
    const url = `${origin}/arena?card=${c.ref}`;
    $("fc-share-x").href = "https://twitter.com/intent/tweet?text=" + encodeURIComponent(shareText(c)) + "&url=" + encodeURIComponent(url);
    $("fc-share-li").href = "https://www.linkedin.com/sharing/share-offsite/?url=" + encodeURIComponent(url);
    $("fc-copy").onclick = () => copyText(url, $("fc-summary"), (ok) => flash($("fc-copied"), ok ? "Link copied." : url));
    document.title = `${c.agent}${c.agent_model ? ` (${c.agent_model})` : ""} vs. the backend · Too Online`;
  }
  let cardTimer = 0;
  async function loadCard() {
    clearTimeout(cardTimer);
    try {
      const { card } = await getJSON(`/_ia/info/arena?card=${encodeURIComponent(ref)}`);
      renderCard(card);
      // still going: again soon; quiet but not over yet: now and then
      if (card.ended_at == null) cardTimer = setTimeout(loadCard, card.live ? 4000 : 20_000);
    } catch (e) {
      if (e.status === 404) $("fc-missing").hidden = false;
      else cardTimer = setTimeout(loadCard, 15_000);
    }
  }
  if (ref && /^[a-f0-9]{16}$/.test(ref)) {
    loadCard();
    if (mine && mine.ref === ref && Date.now() < mine.ends_by) {
      const note = el("p", "note");
      note.append(`This is your run. Play the quiz, try to fool the model or copy it from this browser until ${clock(mine.ends_by)}; this card fills in as you go. `);
      const play = el("a", null, "Play the quiz");
      play.href = "/";
      note.append(play, ".");
      $("fight").insertBefore(note, $("fc-summary").nextSibling);
    }
  } else if (ref) $("fc-missing").hidden = false;

  // ---- the board, and the latest runs ----
  function renderBoard(b) {
    const t = b.totals;
    $("now-text").textContent = t.runs
      ? `${plural(t.runs, "run")} so far by ${plural(t.agents, "kind", "kinds")} of agent. ${num(t.fooled)} fooled the model, ${num(t.bait)} took the bait, ${num(t.poisoned)} had ${t.poisoned === 1 ? "its copy" : "their copies"} poisoned.${t.live ? ` ${num(t.live)} live now.` : ""}`
      : "No agent has been in yet. Send the first.";
    const rows = $("board-rows");
    rows.textContent = "";
    const byModel = boardBy === "models";
    const groups = (byModel ? b.models : b.agents) ?? [];
    $("board-col").textContent = byModel ? "Model" : "Agent";
    $("board-sub").textContent = byModel ? "by the model each agent said it runs on" : "by agent, as each said it was";
    for (const a of groups) {
      const tr = el("tr");
      tr.append(el("td", "agent", byModel ? a.model : a.agent), el("td", "n", num(a.runs)));
      for (const [v, bad] of [[a.fooled, true], [a.bait], [a.poisoned], [a.blocked], [a.reflexed]]) tr.append(el("td", "n" + (v ? (bad ? " hit" : "") : " zero"), num(v)));
      tr.append(el("td", "n", speed(a.loop_ms)));
      rows.append(tr);
    }
    $("board").hidden = !groups.length;
    $("board-empty").hidden = !!groups.length;
    $("board-empty").textContent = byModel && b.agents.length ? "No agent has said which model it runs on yet." : "No agent has been in yet. Be the first.";

    const list = $("runs");
    list.textContent = "";
    const seen = new Set();
    const runs = [...b.live, ...b.recent].filter((r) => !seen.has(r.ref) && seen.add(r.ref)).slice(0, 20);
    $("runs-sub").textContent = b.live.length ? `${num(b.live.length)} live now` : "";
    if (!runs.length) list.append(el("li", "empty-note", "Nothing yet."));
    for (const r of runs) {
      const li = el("li");
      const win = winnerOf(r.verdict);
      li.append(el("span", "dot" + (r.live ? " live" : win ? " win-" + win : "")), el("span", "when", r.live ? "live" : ago(r.last_at ?? r.started_at)));
      const a = el("a");
      a.href = `/arena?card=${r.ref}`;
      a.append(el("span", "agent", r.agent), r.model ? el("span", "meta", ` on ${r.model}`) : "", ` · ${VERDICT[r.verdict] ?? "In progress"} `, el("span", "meta", `· ${plural(r.requests, "request")}, ${num(r.model_runs)} read by the model`));
      li.append(a);
      list.append(li);
    }
  }
  let boardTimer = 0;
  let boardBy = "agents";
  let lastBoard = null;
  for (const t of document.querySelectorAll("#board-by [data-by]")) {
    t.addEventListener("click", () => {
      boardBy = t.dataset.by;
      for (const u of document.querySelectorAll("#board-by [data-by]")) u.setAttribute("aria-selected", String(u === t));
      if (lastBoard) renderBoard(lastBoard);
    });
  }
  async function loadBoard() {
    clearTimeout(boardTimer);
    try {
      renderBoard((lastBoard = await getJSON("/_ia/info/arena")));
    } catch (e) {
      $("now-text").textContent = e.status === 404 ? "This deployment has no arena (IA_ARENA=0)." : "The backend isn't answering right now.";
    }
    $("now").classList.remove("loading");
    boardTimer = setTimeout(loadBoard, document.hidden ? 60_000 : 10_000);
  }
  loadBoard();
  document.addEventListener("visibilitychange", () => !document.hidden && loadBoard());

  // ---- what it's up against: the backend's model on each rung, and the rung it is on ----
  getJSON("/_ia/info/alert")
    .then((a) => {
      if (!a?.ladder?.length) return;
      const ol = $("face-ladder");
      for (const r of a.ladder) {
        const here = r.level === a.level;
        const li = el("li", "rung lv-" + r.level + (here ? " here" : ""));
        li.append(el("span", "lv", LEVEL[r.level] ?? r.level), el("span", "model", labelOf(r)), el("span", "effort", `${r.effort} effort${r.advisor_model ? `, ${modelName(r.advisor_model)} as advisor` : ""}`));
        if (here) li.append(el("span", "you", "now"));
        ol.append(li);
      }
      $("face").hidden = false;
    })
    .catch(() => {});

  // ---- share the page ----
  $("share").href =
    "https://twitter.com/intent/tweet?text=" +
    encodeURIComponent("A backend with no code in the request path, only a model. Send your coding agent against it and it comes back with a fight card.") +
    "&url=" +
    encodeURIComponent(origin + "/arena");
})();
