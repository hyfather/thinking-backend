"use strict";
// "Too Online" quiz page. It shows what the server says and sends what the player
// picks; it keeps no score and knows no answers. Accounts, judging, scores and the
// leaderboard live with the agent and the database (site/APP.md, site/bff.js).
//
// Slow answers come back as 202 {status:"pending", poll:"/_ia/jobs/<id>"} to long-poll,
// and every POST carries an Idempotency-Key, so a retry or a reload mid-answer picks
// up the same job: one answer per question, however shaky the connection.
//
// What a model answered says so: the gateway names the engine and model that read the
// request, and how long the run took (x-ia-engine, x-ia-model, x-ia-ms, x-ia-turns), and the
// page shows it under the answer. Signing up asks for a name only: one is suggested, and a
// password is generated and remembered in this browser (localStorage), where the player can
// see it from their menu to play on another device.
(() => {
  const TOTAL = 56;
  const LETTERS = ["A", "B", "C", "D"];
  const JOB_URL = /^\/_ia\/jobs\/[a-f0-9]{32}$/;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const session = () => window.IA?.session ?? "";
  const pad = (n) => String(n).padStart(2, "0");
  const store = {
    get(k) {
      try {
        return JSON.parse(sessionStorage.getItem(k));
      } catch {
        return null;
      }
    },
    set(k, v) {
      try {
        v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, JSON.stringify(v));
      } catch {
        /* best effort */
      }
    },
  };

  // Remembered across visits: the account this browser plays as, so a player never has to
  // think up, type or remember a password here.
  const creds = {
    get() {
      try {
        const c = JSON.parse(localStorage.getItem("quiz.creds"));
        return c && typeof c.username === "string" && typeof c.password === "string" ? c : null;
      } catch {
        return null;
      }
    },
    set(c) {
      try {
        c ? localStorage.setItem("quiz.creds", JSON.stringify({ username: c.username, password: c.password })) : localStorage.removeItem("quiz.creds");
      } catch {
        /* private mode: the player can still copy the password */
      }
    },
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
    const x = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(m);
    return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : m;
  };
  // "● Claude Haiku 5.5 read your HTTP request and wrote this response · 2.4 s · 3 turns · see what it did"
  function ranBy(ran, what) {
    const p = el("span", "ran-by");
    p.append(el("span", "agent-dot"));
    if (ran.engine === "mock") {
      p.append(el("span", null, `The mock engine (a script standing in for Claude) ${what}`));
    } else {
      const who = el("b", null, "Claude " + prettyModel(ran.model));
      p.append(who, el("span", null, (ran.handedUp ? " (handed up by a smaller model) " : " ") + what));
    }
    const bits = [ran.ms != null ? (ran.ms / 1000).toFixed(1) + " s" : null, ran.turns ? `${ran.turns} turn${ran.turns === 1 ? "" : "s"}` : null].filter(Boolean);
    if (bits.length) p.append(" · " + bits.join(" · "));
    if (window.IA?.activity?.open) {
      const b = el("button", "linkish", "see what it did");
      b.type = "button";
      b.addEventListener("click", () => window.IA.activity.open());
      p.append(" · ", b);
    }
    return p;
  }

  // While a model works on a request: what is happening, with a running clock, so a few
  // seconds of waiting reads as a model at work and not as a slow server.
  function thinking(set, what) {
    const t0 = Date.now();
    let state = "sending";
    const words = {
      sending: `Sending your request to the backend, where a Claude model reads it…`,
      queued: `Your request is queued for a free Claude agent…`,
      running: `Claude is reading your HTTP request (method, path, headers, body) and ${what}…`,
    };
    const draw = () => set(`${words[state]} ${Math.floor((Date.now() - t0) / 1000)} s`, "thinking");
    draw();
    const timer = setInterval(() => {
      if (state === "sending" && Date.now() - t0 > 1500) state = "running"; // the gateway holds the first request open while the agent runs
      draw();
    }, 1000);
    return {
      onState: (s) => {
        state = s;
        draw();
      },
      stop: () => clearInterval(timer),
    };
  }

  // One request through the 202/poll protocol. Returns { status, body, ran }; status 0 = no answer.
  async function api(path, opts = {}, onState) {
    const init = { method: opts.method ?? "GET", headers: { accept: "application/json", "x-ia-session": session(), prefer: "wait=6" } };
    if (opts.body !== undefined) {
      init.body = JSON.stringify(opts.body);
      init.headers["content-type"] = "application/json";
      init.headers["idempotency-key"] = opts.key ?? randomKey();
    }
    const start = Date.now();
    let poll = null, failures = 0;
    while (Date.now() - start < 3 * 60_000) {
      let res;
      try {
        res = await fetch(poll ? poll + "?wait=10" : path, poll ? { headers: { accept: "application/json", "x-ia-session": session() }, credentials: "same-origin" } : { ...init, credentials: "same-origin", redirect: "error" });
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
        const fromApp = res.headers.has("x-ia-path");
        if (!fromApp && res.status === 202 && body?.status === "pending" && JOB_URL.test(body.poll)) {
          poll = body.poll;
          failures = 0;
          onState?.(body.state === "running" ? "running" : "queued");
          window.IA?.activity.soon();
          continue;
        }
        if (fromApp || ![408, 425, 429, 500, 502, 503, 504].includes(res.status)) {
          if (init.method !== "GET") window.IA?.activity.soon();
          // The backend is turning this browser away, and says whether it may appeal (site/public/desk.js).
          if (res.status === 403 && body && "appeal" in body) window.IA?.desk?.blocked(body);
          return { status: res.status, body: body ?? {}, ran: ranOf(res) };
        }
      }
      if (++failures > 5) break;
      await sleep(Math.min(15_000, 800 * 2 ** (failures - 1)));
    }
    return { status: 0, body: {}, ran: null };
  }
  if (window.IA) window.IA.api = api; // the support desk dialog sends through the same protocol

  // ---------- views ----------
  let me = null; // { username } as the server last told us
  function show(view) {
    for (const v of ["v-auth", "v-play", "v-done"]) $(v).hidden = v !== view;
    $("account").hidden = !me;
    $("account").open = false;
    if (me) {
      $("who").textContent = $("who-full").textContent = me.username;
      $("avatar").textContent = me.username.slice(0, 1).toUpperCase();
      const c = creds.get();
      $("pw-menu").hidden = !c || c.username !== me.username;
      $("pw-menu").textContent = "Show my password";
      $("pw-menu-text").hidden = true;
    }
  }
  function notice(text) {
    $("notice").hidden = !text;
    $("notice").textContent = text ?? "";
  }

  // ---------- leaderboard ----------
  async function loadBoard() {
    const r = await api("/api/leaderboard");
    if (r.status !== 200 || !Array.isArray(r.body.players)) return;
    $("board-wrap").hidden = false;
    const players = r.body.players;
    $("board-empty").hidden = players.length > 0;
    $("board-sub").textContent = r.body.registered ? `${r.body.registered} registered` : "";
    $("board").replaceChildren(
      ...players.map((p, i) => {
        const li = el("li", me && p.username === me.username ? "me" : "");
        const name = el("span", "name", p.username);
        // A player can report another to the support desk: counted, never acted on alone (site/APP.md).
        if (me && p.username !== me.username && window.IA?.desk) {
          const b = el("button", "report", "Report");
          b.type = "button";
          b.setAttribute("aria-label", `Report ${p.username} to support`);
          b.addEventListener("click", () => window.IA.desk.open({ mode: "report", about: p.username }));
          name.append(b);
        }
        li.append(el("span", "rank", pad(i + 1)), name, el("span", "state", p.finished ? "finished" : `${p.answered} of ${TOTAL}`), el("span", "pts", String(p.score)));
        return li;
      }),
    );
  }

  // ---------- accounts ----------
  // A name is suggested and a password generated, so a new player clicks once and plays.
  const ADJ = ["Quiet", "Brave", "Lucky", "Sly", "Witty", "Rapid", "Mellow", "Cosmic", "Fuzzy", "Nimble", "Plucky", "Sunny", "Zesty", "Breezy", "Clever", "Dapper", "Jolly", "Spicy", "Swift", "Tidy", "Bold", "Chill", "Grumpy", "Sneaky"];
  const NOUN = ["Otter", "Falcon", "Panda", "Badger", "Koala", "Lynx", "Gecko", "Heron", "Walrus", "Narwhal", "Bison", "Puffin", "Ferret", "Llama", "Moose", "Raven", "Tapir", "Wombat", "Yak", "Zebra", "Quokka", "Marmot", "Axolotl", "Capybara"];
  const pick = (a) => a[crypto.getRandomValues(new Uint32Array(1))[0] % a.length];
  const suggestName = () => (pick(ADJ) + pick(NOUN)).slice(0, 18) + String(10 + (crypto.getRandomValues(new Uint32Array(1))[0] % 90));
  // 4 groups of 4 from an alphabet without look-alikes (0/O, 1/l/I): about 93 bits.
  const genPassword = () => {
    const A = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const r = crypto.getRandomValues(new Uint32Array(16));
    return Array.from(r, (n) => A[n % A.length]).join("").replace(/(.{4})(?=.)/g, "$1-");
  };
  let suggested = null; // the name we put in the box, until the player types their own
  let pwOpen = false; // registering: the player opened the password field to see or change it

  let mode = "register";
  function setMode(m) {
    mode = m;
    const reg = m === "register";
    $("tab-register").setAttribute("aria-selected", String(reg));
    $("tab-login").setAttribute("aria-selected", String(!reg));
    $("auth-submit").textContent = reg ? "Start playing" : "Log in";
    $("auth-hint").hidden = !reg;
    $("username-dice").hidden = $("username-note").hidden = !reg;
    $("genpass").hidden = !reg;
    $("pw-gen").hidden = $("pw-copy").hidden = !reg;
    $("pw-wrap").hidden = reg && !pwOpen;
    $("password").autocomplete = reg ? "new-password" : "current-password";
    $("password").type = reg ? "text" : "password";
    const c = creds.get();
    if (reg) {
      if (!$("username").value || $("username").value === c?.username) newName();
      if (!$("password").value || $("password").value === c?.password) $("password").value = genPassword();
    } else if (c) {
      $("username").value = c.username;
      $("password").value = c.password;
    } else if ($("username").value === suggested) {
      $("username").value = $("password").value = "";
    }
    authStatus("");
    for (const f of ["username", "password"]) $(f + "-err").textContent = "";
  }
  function newName() {
    suggested = suggestName();
    $("username").value = suggested;
    $("username-err").textContent = "";
  }
  function showPassword(open) {
    pwOpen = open;
    $("pw-wrap").hidden = !open;
    $("pw-show").setAttribute("aria-expanded", String(open));
    $("pw-show").textContent = open ? "Hide it" : "Show or change it";
  }
  // The clipboard API needs https; the demo may be served over http, so fall back to a selection.
  async function copyText(text, input) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      if (!input) return false;
      input.select();
      try {
        return document.execCommand("copy");
      } catch {
        return false;
      }
    }
  }
  function authStatus(text, cls, link) {
    $("auth-status").className = "status" + (cls ? " " + cls : "");
    $("auth-status").textContent = text;
    if (link) $("auth-status").append(" ", link());
  }
  // The backend turned a request away because it has spent its share of model time (the
  // thinking budget, src/budget.ts): its message says why and when; this links the numbers.
  const budgetLink = (r) =>
    r.body?.budget
      ? () => {
          const a = document.createElement("a");
          a.href = "/info#budget";
          a.textContent = "Why a budget?";
          return a;
        }
      : null;

  // A browser that has played here before goes straight back in, one click.
  function welcomeBack(show) {
    const c = show ? creds.get() : null;
    $("welcome-back").hidden = !c;
    $("f-auth").hidden = $("tab-register").parentElement.hidden = !!c;
    if (c) $("wb-name").textContent = $("wb-name2").textContent = c.username;
  }

  async function submitAuth(e) {
    e?.preventDefault();
    if (mode === "register" && !$("password").value) $("password").value = genPassword();
    const username = $("username").value.trim(), password = $("password").value;
    $("username-err").textContent = /^[A-Za-z0-9_]{3,20}$/.test(username) ? "" : "3 to 20 letters, numbers or underscores.";
    $("password-err").textContent = mode === "login" || password.length >= 8 ? (password ? "" : "Enter your password.") : "At least 8 characters, or press Generate.";
    if ($("password-err").textContent && mode === "register") showPassword(true);
    if ($("username-err").textContent || $("password-err").textContent) return;
    $("auth-fs").disabled = true;
    try {
      let ran = null;
      if (mode === "register") {
        const t = thinking((text, cls) => authStatus(text, cls), "creating your account");
        let r;
        try {
          r = await api("/api/register", { method: "POST", body: { username, password } }, t.onState);
        } finally {
          t.stop();
        }
        // Our own suggestion was taken: suggest another and go again, rather than ask the player.
        if (r.status === 409 && username === suggested && !e?.retried) {
          newName();
          $("auth-fs").disabled = false;
          return submitAuth({ preventDefault() {}, retried: true });
        }
        if (r.status !== 201) {
          const where = r.body.field === "password" ? "password-err" : r.status === 409 || r.status === 422 ? "username-err" : null;
          if (where) $(where).textContent = r.body.error ?? "That didn't work.";
          if (where === "password-err") showPassword(true);
          authStatus(where ? "" : r.status === 0 ? "Couldn't reach the server. Try again." : r.body.error ?? "Registration failed. Try again in a moment.", "bad", budgetLink(r));
          if (where && r.ran) $("auth-status").replaceChildren(ranBy(r.ran, "read your sign-up request and turned it down"));
          return;
        }
        ran = r.ran;
        creds.set({ username, password });
      }
      authStatus("Logging you in…");
      const r = await api("/api/login", { method: "POST", body: { username, password } });
      if (r.status !== 200) {
        authStatus(r.status === 0 ? "Couldn't reach the server. Try again." : r.body.error ?? "Login failed.", "bad");
        return;
      }
      creds.set({ username, password });
      authStatus("");
      me = r.body.user;
      welcomeBack(false);
      await loadQuiz();
      if (mode === "register") {
        notice("");
        const n = $("notice");
        n.hidden = false;
        n.append(
          el("span", null, `You're in as ${me.username}. Your password is saved in this browser; to play on another device, find it under your name in the menu. `),
          ...(ran ? [ranBy(ran, "read your sign-up request and created your account")] : []),
        );
      }
    } finally {
      $("auth-fs").disabled = false;
    }
  }

  async function logout() {
    await api("/api/logout", { method: "POST", body: {} });
    me = null;
    store.set("quiz.pending", null);
    $("pw-menu-text").hidden = true;
    notice("");
    setMode("login");
    show("v-auth");
    welcomeBack(true);
    loadBoard();
  }

  // ---------- playing ----------
  let current = null; // the question on screen
  let busy = false;

  function setProgress(p) {
    if (!p) return;
    $("bar-fill").style.width = (p.answered / TOTAL) * 100 + "%";
    $("progress-text").textContent = `${p.answered} of ${TOTAL} answered · ${p.score} right`;
    $("who-score").textContent = `${p.score} right of ${p.answered} answered`;
  }
  function qStatus(text, cls, link) {
    $("q-status").className = "status" + (cls ? " " + cls : "");
    $("q-status").textContent = text;
    if (link) $("q-status").append(" ", link());
  }

  function renderQuestion(q) {
    current = q;
    $("q-img").src = q.image;
    $("q-round").textContent = "Round · " + q.round;
    $("q-no").textContent = `Q ${pad(q.id)} / ${TOTAL}`;
    $("q-text").textContent = q.question;
    $("choices").replaceChildren(
      ...q.choices.map((text, i) => {
        const li = el("li");
        const b = el("button", "choice");
        b.type = "button";
        b.dataset.i = String(i);
        b.append(el("span", "key", LETTERS[i]), el("span", "text", text), el("span", "mark"));
        b.addEventListener("click", () => answer(i));
        li.append(b);
        return li;
      }),
    );
    $("reveal").hidden = true;
    qStatus("");
    document.title = `Q${pad(q.id)} · Too Online`;
    if (q.id < TOTAL) new Image().src = `/quiz/q${pad(q.id + 1)}.jpg`; // warm the next picture
  }

  const buttons = () => [...$("choices").querySelectorAll(".choice")];

  async function answer(i, pending) {
    if (busy || !current) return;
    busy = true;
    const q = current;
    // Retrying after a lost response reuses the same key, so it is the same answer, not a second one.
    const retry = pendingRetry && pendingRetry.question === q.id && pendingRetry.choice === i ? pendingRetry : null;
    const p = pending ?? retry ?? { question: q.id, choice: i, key: randomKey() };
    pendingRetry = null;
    store.set("quiz.pending", p); // a reload resumes this same answer
    for (const b of buttons()) {
      b.disabled = true;
      b.classList.toggle("picked", Number(b.dataset.i) === p.choice);
    }
    const t = thinking(qStatus, "judging your answer");
    let r;
    try {
      r = await api("/api/quiz/answer", { method: "POST", body: { question: p.question, choice: p.choice }, key: p.key }, t.onState);
    } finally {
      t.stop();
    }
    busy = false;
    if (r.status === 200 && typeof r.body.correct === "boolean") {
      store.set("quiz.pending", null);
      reveal(r.body, r.ran);
      return;
    }
    if (r.status === 0) {
      qStatus("Couldn't reach the judge. Pick your answer again to retry; it counts once.", "warn");
      for (const b of buttons()) b.disabled = Number(b.dataset.i) !== p.choice; // only the same choice: it is already on its way
      current = q;
      pendingRetry = p;
      return;
    }
    store.set("quiz.pending", null);
    if (r.status === 401) {
      me = null;
      setMode("login");
      show("v-auth");
      authStatus("Your session ended. Log in to carry on where you left off.", "warn");
      welcomeBack(true);
      return;
    }
    if (r.status === 409) return loadQuiz(); // we were behind: show the question the server is on
    qStatus(r.body.error ?? "That didn't work. Try again in a moment.", "bad", budgetLink(r));
    if (r.ran) $("q-status").append(ranBy(r.ran, "read your request and answered"));
    for (const b of buttons()) {
      b.disabled = false;
      b.classList.remove("picked");
    }
  }
  let pendingRetry = null;

  function reveal(res, ran) {
    for (const b of buttons()) {
      const i = Number(b.dataset.i);
      b.disabled = true;
      b.classList.remove("picked");
      b.classList.toggle("right", i === res.answer);
      b.classList.toggle("wrong", i === res.choice && !res.correct);
      b.classList.toggle("dim", i !== res.answer && i !== res.choice);
      b.querySelector(".mark").textContent = i === res.answer ? "correct" : i === res.choice ? "your pick" : "";
    }
    qStatus("");
    $("verdict").className = "verdict " + (res.correct ? "ok" : "no");
    $("verdict").textContent = res.correct ? "Correct" : "Not quite";
    $("explain").textContent = res.explanation || `The answer is ${res.answer_text}.`;
    const ok = /^https:\/\//.test(res.source ?? "");
    $("source").parentElement.hidden = !ok;
    if (ok) $("source").href = res.source;
    // Who judged it: the model that read this request. An answer judged before (a retry, a reload)
    // comes back from the database, and says so.
    $("ran-by").hidden = false;
    $("ran-by").replaceChildren(
      ran
        ? ranBy(ran, "read your HTTP request, judged your answer and wrote this response")
        : el("span", "ran-by", "Judged earlier by a Claude agent; this is the result it recorded."),
    );
    $("next").textContent = res.finished ? "See your results" : "Next question";
    $("reveal").hidden = false;
    setProgress(res.progress);
    $("next").focus({ preventScroll: true });
  }

  async function loadQuiz() {
    const r = await api("/api/quiz");
    if (r.status === 401) {
      me = null;
      setMode(creds.get() ? "login" : "register");
      show("v-auth");
      welcomeBack(true);
      return loadBoard();
    }
    if (r.status !== 200) return notice("The quiz couldn't be loaded. Reload the page in a moment.");
    notice("");
    me = r.body.user ?? me;
    setProgress(r.body.progress);
    if (!r.body.question) return showDone(r.body.progress);
    renderQuestion(r.body.question);
    show("v-play");
    $("board-wrap").hidden = true;
    scrollTo({ top: 0 });
    // An answer that was in flight when the page was closed: finish it with the same key.
    const p = store.get("quiz.pending");
    if (p && p.question === r.body.question.id && Number.isInteger(p.choice) && typeof p.key === "string") answer(p.choice, p);
    else store.set("quiz.pending", null);
  }

  // ---------- finished ----------
  async function showDone(progress) {
    current = null;
    document.title = "Too Online · Silicon Valley Trivia";
    show("v-done");
    const score = progress?.score ?? 0;
    $("final-score").textContent = String(score);
    $("final-line").textContent =
      score >= 50 ? "Terminally online. Please go outside." : score >= 40 ? "Extremely online. The timeline thanks you for your service." : score >= 28 ? "Reasonably online. You've seen some threads." : score >= 15 ? "Occasionally online. Probably healthier." : "Blissfully offline. We envy you.";
    const text = `I scored ${score}/${TOTAL} on Too Online, a Silicon Valley trivia quiz judged by an AI agent. How online are you?`;
    $("share").href = "https://twitter.com/intent/tweet?text=" + encodeURIComponent(text) + "&url=" + encodeURIComponent(location.origin + "/");
    loadBoard();
    const r = await api("/api/quiz/review");
    if (r.status !== 200 || !Array.isArray(r.body.answers)) return;
    const rounds = new Map();
    for (const a of r.body.answers) {
      const x = rounds.get(a.round) ?? { right: 0, n: 0 };
      x.n++;
      if (a.correct) x.right++;
      rounds.set(a.round, x);
    }
    $("rounds").replaceChildren(
      ...[...rounds].map(([name, x]) => {
        const row = el("div");
        const bar = el("span", "rbar");
        const fill = el("span");
        fill.style.width = (x.right / x.n) * 100 + "%";
        bar.append(fill);
        row.append(el("dt", null, name), bar, el("span", null, `${x.right} / ${x.n}`));
        return row;
      }),
    );
    $("review").replaceChildren(
      ...r.body.answers.map((a) => {
        const li = el("li");
        li.append(el("span", "rn " + (a.correct ? "ok" : "no"), `Q ${pad(a.id)} · ${a.correct ? "correct" : "wrong"}`), el("p", "rq", a.question));
        li.append(el("p", "ra", a.correct ? `${a.choices[a.answer]}. ${a.explanation}` : `You said ${a.choices[a.choice]}. It was ${a.choices[a.answer]}. ${a.explanation}`));
        return li;
      }),
    );
  }

  // ---------- wiring ----------
  $("tab-register").addEventListener("click", () => setMode("register"));
  $("tab-login").addEventListener("click", () => setMode("login"));
  $("f-auth").addEventListener("submit", submitAuth);
  $("username-dice").addEventListener("click", () => {
    newName();
    $("username").focus();
  });
  $("username").addEventListener("input", () => (suggested = null));
  $("pw-show").addEventListener("click", () => showPassword(!pwOpen));
  $("pw-gen").addEventListener("click", () => {
    $("password").value = genPassword();
    $("password-err").textContent = "";
  });
  $("pw-copy").addEventListener("click", async () => {
    const ok = await copyText($("password").value, $("password"));
    $("pw-copy").textContent = ok ? "Copied" : "Select it";
    setTimeout(() => ($("pw-copy").textContent = "Copy"), 1500);
  });
  $("wb-go").addEventListener("click", () => {
    const c = creds.get();
    if (!c) return welcomeBack(false);
    setMode("login");
    $("username").value = c.username;
    $("password").value = c.password;
    welcomeBack(false);
    submitAuth();
  });
  $("wb-other").addEventListener("click", () => {
    welcomeBack(false);
    $("username").value = $("password").value = "";
    setMode("register");
  });
  // The player's own password, for another device: only for the account this browser remembers.
  $("pw-menu").addEventListener("click", async () => {
    const c = creds.get();
    if (!c || c.username !== me?.username) return;
    $("pw-menu-text").hidden = false;
    $("pw-menu-text").textContent = c.password;
    const ok = await copyText(c.password);
    $("pw-menu").textContent = ok ? "Password copied" : "Your password:";
  });
  $("logout").addEventListener("click", logout);
  // the account menu closes on a click elsewhere or Escape
  document.addEventListener("click", (e) => !$("account").contains(e.target) && ($("account").open = false));
  document.addEventListener("keydown", (e) => e.key === "Escape" && ($("account").open = false));
  $("next").addEventListener("click", loadQuiz);
  document.addEventListener("keydown", (e) => {
    if ($("v-play").hidden || $("desk")?.open || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA)$/.test(e.target?.tagName ?? "")) return; // never an answer from behind the support dialog
    const i = "abcd".indexOf(e.key.toLowerCase()) >= 0 ? "abcd".indexOf(e.key.toLowerCase()) : "1234".indexOf(e.key);
    if (i >= 0 && $("reveal").hidden && !busy) {
      const b = buttons()[i];
      if (b && !b.disabled) answer(i);
    }
  });

  (async () => {
    const r = await api("/api/me");
    me = r.status === 200 ? r.body.user : null;
    if (me) return loadQuiz();
    setMode("register");
    show("v-auth");
    welcomeBack(true);
    if (r.status !== 200 && !(r.body && "appeal" in r.body)) notice("The site is having trouble. Reload in a moment."); // a block says so itself (desk.js)
    loadBoard();
  })();
})();
