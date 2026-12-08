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
// page shows it under the answer. Signing up asks for a name only: one is suggested, and a
// password is generated and remembered in this browser (localStorage), where the player can
// see it from their menu to play on another device.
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
  if (window.IA) window.IA.api = api; // the support desk dialog sends through the same protocol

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
      if (mode === "register") {
        authStatus("");
        authPanel.sending();
        const r = await api("/api/register", { method: "POST", body: { username, password } }, authPanel.progress);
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
          if (r.status === 0) authPanel.fail("Couldn't reach the server. Try again.");
          else authPanel.done({ ...r, verdict: "no", text: r.ran ? `Turned down: ${r.body.error ?? "the model said no"}` : (r.body.error ?? "Registration failed. Try again in a moment.") });
          if (!where) authStatus("", "bad", budgetLink(r));
          return;
        }
        authPanel.clear();
        creds.set({ username, password });
        // Signing up logs you in: the agent that made the account started its session, and says
        // so by sending the new player's progress. (A backend from before that doesn't: the
        // frontend can be deployed ahead of it, so then log in the long way, below.)
        if (r.body.user && r.body.progress) {
          authStatus("");
          me = r.body.user;
          welcomeBack(false);
          await loadQuiz();
          return;
        }
      }
      // A login is a model's decision like any other request, so it shows its steps too.
      authStatus("");
      authPanel.sending();
      const r = await api("/api/login", { method: "POST", body: { username, password } }, authPanel.progress);
      if (r.status !== 200) {
        if (r.status === 0) authPanel.fail("Couldn't reach the server. Try again.");
        else authPanel.done({ ...r, verdict: "no", text: r.ran ? `Turned down: ${r.body.error ?? "the model said no"}` : (r.body.error ?? "Login failed.") });
        authStatus(r.status === 0 ? "" : r.body.error ?? "Login failed.", "bad", budgetLink(r));
        return;
      }
      authPanel.clear();
      creds.set({ username, password });
      me = r.body.user;
      welcomeBack(false);
      await loadQuiz();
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
    qPanel.clear();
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
      if (kept) qPanel.done({ ...r, verdict: "ok", text: `${qPanel.who(r.ran) ?? "A model"} read your HTTP request, judged your answer and wrote this response` });
      else qPanel.clear();
      reveal(r.body, kept);
      return;
    }
    if (r.status === 0) {
      qPanel.fail("Couldn't reach the judge. Pick your answer again to retry; it counts once.");
      for (const b of buttons()) b.disabled = Number(b.dataset.i) !== p.choice; // only the same choice: it is already on its way
      current = q;
      pendingRetry = p;
      return;
    }
    store.set("quiz.pending", null);
    qPanel.clear();
    if (r.status === 401) {
      me = null;
      setMode("login");
      show("v-auth");
      authStatus("Your session ended. Log in to carry on where you left off.", "warn");
      welcomeBack(true);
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
    $("ran-by").replaceChildren(kept ? "" : el("span", "ran-by", "Judged earlier by a Claude agent; this is the result it recorded."));
    $("next").textContent = res.finished ? "See your results" : "Next question";
    $("reveal").hidden = false;
    setProgress(res.progress);
    $("next").focus({ preventScroll: true });
  }

  async function loadQuiz() {
    const r = await loading(api("/api/quiz"));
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
    try {
      const r = await loading(api("/api/me"));
      me = r.status === 200 ? r.body.user : null;
      if (me) return await loadQuiz();
      setMode("register");
      show("v-auth");
      welcomeBack(true);
      if (r.status !== 200 && !(r.body && "appeal" in r.body)) notice("The site is having trouble. Reload in a moment."); // a block says so itself (desk.js)
      loadBoard();
    } finally {
      if ($("page-loader")) booted(); // the quiz couldn't load: its notice says so, and the loader goes
    }
  })();
})();
