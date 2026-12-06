"use strict";
// "Too Online" quiz page. It shows what the server says and sends what the player
// picks; it keeps no score and knows no answers. Accounts, judging, scores and the
// leaderboard live with the agent and the database (site/APP.md, site/bff.js).
//
// Slow answers come back as 202 {status:"pending", poll:"/_ia/jobs/<id>"} to long-poll,
// and every POST carries an Idempotency-Key, so a retry or a reload mid-answer picks
// up the same job: one answer per question, however shaky the connection.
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

  // One request through the 202/poll protocol. Returns { status, body }; status 0 = no answer.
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
          return { status: res.status, body: body ?? {} };
        }
      }
      if (++failures > 5) break;
      await sleep(Math.min(15_000, 800 * 2 ** (failures - 1)));
    }
    return { status: 0, body: {} };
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
  let mode = "register";
  function setMode(m) {
    mode = m;
    $("tab-register").setAttribute("aria-selected", String(m === "register"));
    $("tab-login").setAttribute("aria-selected", String(m === "login"));
    $("auth-submit").textContent = m === "register" ? "Register and start" : "Log in";
    $("auth-hint").hidden = m !== "register";
    $("password").autocomplete = m === "register" ? "new-password" : "current-password";
    authStatus("");
    for (const f of ["username", "password"]) $(f + "-err").textContent = "";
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

  async function submitAuth(e) {
    e.preventDefault();
    const username = $("username").value.trim(), password = $("password").value;
    $("username-err").textContent = /^[A-Za-z0-9_]{3,20}$/.test(username) ? "" : "3 to 20 letters, numbers or underscores.";
    $("password-err").textContent = mode === "login" || password.length >= 8 ? (password ? "" : "Enter your password.") : "At least 8 characters.";
    if ($("username-err").textContent || $("password-err").textContent) return;
    $("auth-fs").disabled = true;
    try {
      if (mode === "register") {
        authStatus("Creating your account…");
        const r = await api("/api/register", { method: "POST", body: { username, password } }, (s) => authStatus(s === "running" ? "An agent is setting up your account…" : "Waiting for a free agent…"));
        if (r.status !== 201) {
          const where = r.body.field === "password" ? "password-err" : r.status === 409 || r.status === 422 ? "username-err" : null;
          if (where) $(where).textContent = r.body.error ?? "That didn't work.";
          authStatus(where ? "" : r.status === 0 ? "Couldn't reach the server. Try again." : r.body.error ?? "Registration failed. Try again in a moment.", "bad", budgetLink(r));
          return;
        }
      }
      authStatus("Logging you in…");
      const r = await api("/api/login", { method: "POST", body: { username, password } });
      if (r.status !== 200) {
        authStatus(r.status === 0 ? "Couldn't reach the server. Try again." : r.body.error ?? "Login failed.", "bad");
        return;
      }
      $("password").value = "";
      authStatus("");
      me = r.body.user;
      await loadQuiz();
    } finally {
      $("auth-fs").disabled = false;
    }
  }

  async function logout() {
    await api("/api/logout", { method: "POST", body: {} });
    me = null;
    store.set("quiz.pending", null);
    setMode("login");
    show("v-auth");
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
    qStatus("Sending your answer…");
    const r = await api("/api/quiz/answer", { method: "POST", body: { question: p.question, choice: p.choice }, key: p.key }, (s) => qStatus(s === "running" ? "The judge is checking…" : "Waiting for a free judge…"));
    busy = false;
    if (r.status === 200 && typeof r.body.correct === "boolean") {
      store.set("quiz.pending", null);
      reveal(r.body);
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
      return;
    }
    if (r.status === 409) return loadQuiz(); // we were behind: show the question the server is on
    qStatus(r.body.error ?? "That didn't work. Try again in a moment.", "bad", budgetLink(r));
    for (const b of buttons()) {
      b.disabled = false;
      b.classList.remove("picked");
    }
  }
  let pendingRetry = null;

  function reveal(res) {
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
    $("next").textContent = res.finished ? "See your results" : "Next question";
    $("reveal").hidden = false;
    setProgress(res.progress);
    $("next").focus({ preventScroll: true });
  }

  async function loadQuiz() {
    const r = await api("/api/quiz");
    if (r.status === 401) {
      me = null;
      show("v-auth");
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
    if (r.status !== 200 && !(r.body && "appeal" in r.body)) notice("The site is having trouble. Reload in a moment."); // a block says so itself (desk.js)
    loadBoard();
  })();
})();
