"use strict";
// "Too Online" quiz page. It shows what the server says and sends what the player
// picks; it keeps no score and knows no answers. Accounts, judging, scores and the
// leaderboard live with the agent and the database (site/APP.md): every request this page sends,
// a login and a lookup as much as an answer, is read and answered by a model.
//
// Requests go through status.js (window.IAStatus): slow answers come back as 202 with what the
// model is doing so far, long-polled until done, and the page shows each step as it happens in a
// small live panel. Every POST carries an Idempotency-Key, so a retry or a reload mid-answer
// picks up the same job: one answer per question, however shaky the connection.
//
// What a model answered says so: the gateway names the engine and model that read the
// request, and how long the run took (x-ia-engine, x-ia-model, x-ia-ms, x-ia-turns), and the
// page shows it under the answer. Signing up asks for a name only, and the box already holds one
// the backend thought up (GET /api/name); a password is generated and remembered in this browser
// (localStorage), which goes back in with one click on the next visit.
(() => {
  const TOTAL = 56;
  const LETTERS = ["A", "B", "C", "D"];
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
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

  const api = (path, opts, onProgress) => window.IAStatus.api(path, opts, onProgress);

  // The live panels: one under the sign-up form, one under the question (status.js).
  const authPanel = window.IAStatus.create({ what: "the backend" });
  const qPanel = window.IAStatus.create({ what: "the judge" });
  $("auth-status").before(authPanel.el);
  $("q-status").before(qPanel.el);

  // ---------- loading ----------
  // Until the first view is up, the page shows its loader (index.html #page-loader); a later load
  // (the next question) runs a line along the nav. Both are CSS on <body>'s classes.
  document.body.classList.add("booting");
  let loads = 0;
  async function loading(p) {
    loads++;
    document.body.classList.add("loading");
    try {
      return await p;
    } finally {
      if (--loads === 0) document.body.classList.remove("loading");
    }
  }
  const booted = () => {
    document.body.classList.remove("booting");
    $("page-loader").remove();
  };

  // ---------- views ----------
  let me = null; // { username } as the server last told us
  function show(view) {
    if ($("page-loader")) booted();
    for (const v of ["v-auth", "v-play", "v-done"]) $(v).hidden = v !== view;
    window.IANav?.setMe(me); // the menu's "Signed in", on every page (nav.js)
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
        li.append(el("span", "rank", pad(i + 1)), name, el("span", "state", p.finished ? "finished" : `${p.answered} of ${TOTAL}`), el("span", "pts", String(p.score)));
        return li;
      }),
    );
  }

  // ---------- accounts ----------
  // Signing up asks for a name only, and one is already in the box: the backend thinks it up
  // (GET /api/name, a twist on San Francisco), like everything else here. The player keeps it or
  // types their own. A password is generated and kept in this browser, never shown or typed.
  const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
  // 4 groups of 4 from an alphabet without look-alikes (0/O, 1/l/I): about 93 bits.
  const genPassword = () => {
    const A = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const r = crypto.getRandomValues(new Uint32Array(16));
    return Array.from(r, (n) => A[n % A.length]).join("").replace(/(.{4})(?=.)/g, "$1-");
  };
  let suggested = null; // the name the backend put in the box, until the player types their own
  let naming = null; // the GET /api/name on its way, if one is
  function suggestName() {
    if (naming) return naming;
    const input = $("username");
    input.placeholder = "Thinking of a name…";
    $("f-auth").classList.add("naming");
    naming = api("/api/name")
      .then((r) => (r.status === 200 && typeof r.body?.username === "string" && USERNAME.test(r.body.username) ? r.body.username : null))
      .catch(() => null)
      .then((name) => {
        naming = null;
        input.placeholder = "Pick a name";
        $("f-auth").classList.remove("naming");
        // Only into a box the player hasn't typed in meanwhile.
        if (name && (!input.value || input.value === suggested)) {
          input.value = suggested = name;
          $("username-err").textContent = "";
        }
        return name;
      });
    return naming;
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

  // Signed out: a browser that has played here before goes straight back in, one click; any
  // other gets the name box, with a name in it.
  function showAuth() {
    show("v-auth");
    const c = creds.get();
    welcomeBack(!!c);
    if (!c && !$("username").value) suggestName();
  }
  function welcomeBack(on) {
    const c = on ? creds.get() : null;
    $("welcome-back").hidden = !c;
    $("f-auth").hidden = !!c;
    if (c) $("wb-name").textContent = $("wb-name2").textContent = c.username;
  }
  async function signedIn(user) {
    authPanel.clear();
    authStatus("");
    me = user;
    welcomeBack(false);
    await loadQuiz();
  }

  async function register(e) {
    e?.preventDefault();
    if (!$("username").value.trim() && naming) await naming; // the suggestion is on its way: use it
    const username = $("username").value.trim();
    $("username-err").textContent = USERNAME.test(username) ? "" : "3 to 20 letters, numbers or underscores.";
    if ($("username-err").textContent) return;
    const password = genPassword();
    $("auth-fs").disabled = true;
    try {
      authStatus("");
      authPanel.sending();
      const r = await api("/api/register", { method: "POST", body: { username, password } }, authPanel.progress);
      // The suggestion was taken in the meantime: ask for another and go again, rather than ask the player.
      if (r.status === 409 && username === suggested && !e?.retried) {
        $("username").value = "";
        suggested = null;
        if (await suggestName()) {
          $("auth-fs").disabled = false;
          return register({ preventDefault() {}, retried: true });
        }
      }
      if (r.status !== 201) {
        const field = r.status === 409 || r.status === 422;
        if (field) $("username-err").textContent = r.body.error ?? "That didn't work.";
        if (r.status === 0) authPanel.fail("Couldn't reach the server. Try again.");
        else authPanel.done({ ...r, verdict: "no", text: r.ran ? `Turned down: ${r.body.error ?? "the model said no"}` : (r.body.error ?? "Registration failed. Try again in a moment.") });
        if (!field) authStatus("", "bad", budgetLink(r));
        return;
      }
      creds.set({ username, password });
      // Signing up logs you in: the agent that made the account started its session, and says
      // so by sending the new player's progress. (A backend from before that doesn't: the
      // frontend can be deployed ahead of it, so then log in the long way.)
      if (r.body.user && r.body.progress) return await signedIn(r.body.user);
      await login({ username, password });
    } finally {
      $("auth-fs").disabled = false;
    }
  }

  // Back in as the account this browser remembers. A login is a model's decision like any other
  // request, so it shows its steps too.
  async function login(c) {
    authStatus("");
    authPanel.sending();
    $("wb-go").disabled = true;
    try {
      const r = await api("/api/login", { method: "POST", body: { username: c.username, password: c.password } }, authPanel.progress);
      if (r.status !== 200) {
        if (r.status === 0) authPanel.fail("Couldn't reach the server. Try again.");
        else authPanel.done({ ...r, verdict: "no", text: r.ran ? `Turned down: ${r.body.error ?? "the model said no"}` : (r.body.error ?? "Login failed.") });
        authStatus(r.status === 0 ? "" : r.body.error ?? "Login failed.", "bad", budgetLink(r));
        welcomeBack(true);
        return;
      }
      await signedIn(r.body.user);
    } finally {
      $("wb-go").disabled = false;
    }
  }

  async function logout() {
    await api("/api/logout", { method: "POST", body: {} });
    me = null;
    store.set("quiz.pending", null);
    notice("");
    authStatus("");
    showAuth();
    loadBoard();
  }

  // ---------- playing ----------
  let current = null; // the question on screen
  let busy = false;

  function setProgress(p) {
    if (!p) return;
    $("bar-fill").style.width = (p.answered / TOTAL) * 100 + "%";
    $("progress-text").textContent = `${p.answered} of ${TOTAL} answered · ${p.score} right`;
    if (me) window.IANav?.setMe(me, p);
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
    qPanel.clear();
    document.title = `Q${pad(q.id)} · Too Online · HTTPR`;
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
    qStatus("");
    qPanel.sending();
    const r = await api("/api/quiz/answer", { method: "POST", body: { question: p.question, choice: p.choice }, key: p.key }, qPanel.progress);
    busy = false;
    if (r.status === 200 && typeof r.body.correct === "boolean") {
      store.set("quiz.pending", null);
      // The panel stays under the answer: who judged it, where the time went, and (Inspect) every
      // model response and tool call of the run. An answer judged before has no run to show.
      // Kept whenever a model judged it, whether or not the backend named the model.
      const kept = !!r.ran || r.via === "agent" || r.via === "coalesced" || qPanel.stage !== "sent";
      if (kept) qPanel.done({ ...r, verdict: "ok", text: `Judged by ${qPanel.who(r.ran) ?? "a model"}` });
      else qPanel.clear();
      reveal(r.body, kept);
      return;
    }
    if (r.status === 0) {
      qPanel.fail("Couldn't reach the judge. Pick the same answer to retry.");
      for (const b of buttons()) b.disabled = Number(b.dataset.i) !== p.choice; // only the same choice: it is already on its way
      current = q;
      pendingRetry = p;
      return;
    }
    store.set("quiz.pending", null);
    qPanel.clear();
    if (r.status === 401) {
      me = null;
      showAuth();
      authStatus("Your session ended. Continue to pick up where you left off.", "warn");
      return;
    }
    if (r.status === 409) return loadQuiz(); // we were behind: show the question the server is on
    qPanel.done({ ...r, verdict: "no", text: r.body.error ?? "That didn't work. Try again in a moment." });
    if (r.body?.budget) qStatus("", "bad", budgetLink(r));
    for (const b of buttons()) {
      b.disabled = false;
      b.classList.remove("picked");
    }
  }
  let pendingRetry = null;

  function reveal(res, kept) {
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
    // (A model's run says so in the panel above, which stays.)
    $("ran-by").hidden = kept;
    $("ran-by").replaceChildren(kept ? "" : el("span", "ran-by", "Judged earlier."));
    $("next").textContent = res.finished ? "See your results" : "Next question";
    $("reveal").hidden = false;
    setProgress(res.progress);
    $("next").focus({ preventScroll: true });
    // The verdict and the way on, in view: on a phone they can land under the inspector, which
    // keeps the bottom of the window (inspector.js sets the scroll padding to clear it).
    requestAnimationFrame(() => $("next").scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }));
  }

  async function loadQuiz() {
    const r = await loading(api("/api/quiz"));
    if (r.status === 401) {
      me = null;
      showAuth();
      return loadBoard();
    }
    if (r.status !== 200) return notice("The quiz couldn't be loaded. Reload in a moment.");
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
    document.title = "HTTPR · Too Online, Silicon Valley Trivia";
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
  $("f-auth").addEventListener("submit", register);
  $("username").addEventListener("input", () => (suggested = null));
  $("wb-go").addEventListener("click", () => {
    const c = creds.get();
    if (!c) return showAuth();
    login(c);
  });
  $("wb-other").addEventListener("click", () => {
    authStatus("");
    authPanel.clear();
    welcomeBack(false);
    $("username").value = "";
    suggestName();
  });
  if (window.IANav) window.IANav.onLogout = logout; // the menu's "Log out" (nav.js)
  $("next").addEventListener("click", loadQuiz);
  document.addEventListener("keydown", (e) => {
    if ($("v-play").hidden || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA)$/.test(e.target?.tagName ?? "")) return;
    const i = "abcd".indexOf(e.key.toLowerCase()) >= 0 ? "abcd".indexOf(e.key.toLowerCase()) : "1234".indexOf(e.key);
    if (i >= 0 && $("reveal").hidden && !busy) {
      const b = buttons()[i];
      if (b && !b.disabled) answer(i);
    }
  });

  (async () => {
    try {
      const r = await loading(api("/api/me"));
      me = r.status === 200 ? r.body.user : null;
      if (me) return await loadQuiz();
      showAuth();
      if (r.status !== 200 && r.via !== "blocked") notice("The site is having trouble. Reload in a moment."); // a block says so itself (status.js)
      loadBoard();
    } finally {
      if ($("page-loader")) booted(); // the quiz couldn't load: its notice says so, and the loader goes
    }
  })();
})();
