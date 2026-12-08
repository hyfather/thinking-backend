"use strict";
// The site's top bar (site/public/nav.css): one labelled menu for every page.
//
//   - The button opens a panel of ordinary links. It closes on a click outside, on Escape (back
//     to the button), when focus leaves it, and when a row is used. The arrow keys, Home and End
//     move between its rows.
//   - The page you are on is marked in the panel.
//   - The inspector's row (site/public/inspector.js drives its switch and count) goes if this
//     page has no inspector.
(() => {
  const menu = document.getElementById("nav-menu");
  const trigger = document.getElementById("nav-trigger");
  const panel = document.getElementById("nav-panel");
  if (!menu || !trigger || !panel) return;

  const here = location.pathname.replace(/\/index\.html$/, "/").replace(/\.html$/, "").replace(/(.)\/$/, "$1");
  for (const a of document.querySelectorAll(".topnav a[href^='/']")) {
    const path = a.getAttribute("href").split(/[?#]/)[0];
    if (path === here && !a.classList.contains("brand")) a.setAttribute("aria-current", "page");
  }

  const rows = () => [...panel.querySelectorAll("a, button")].filter((e) => !e.hidden && !e.closest("[hidden]"));
  const isOpen = () => !panel.hidden;
  function open(focus) {
    if (isOpen()) return;
    panel.hidden = false;
    panel.classList.remove("nav-in");
    void panel.offsetWidth;
    panel.classList.add("nav-in");
    trigger.setAttribute("aria-expanded", "true");
    if (focus === "first") rows()[0]?.focus();
    if (focus === "last") rows().at(-1)?.focus();
  }
  function close(refocus) {
    if (!isOpen()) return;
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (refocus) trigger.focus();
  }

  trigger.addEventListener("click", () => (isOpen() ? close() : open()));
  trigger.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") e.preventDefault(), open("first");
    if (e.key === "ArrowUp") e.preventDefault(), open("last");
  });
  panel.addEventListener("keydown", (e) => {
    const list = rows();
    const i = list.indexOf(document.activeElement);
    const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
    if (go === undefined) return;
    e.preventDefault();
    list[(go + list.length) % list.length]?.focus();
  });
  // a row that takes you somewhere, or does its thing, shuts the menu; "Show my password" keeps it
  panel.addEventListener("click", (e) => {
    const row = e.target.closest("a, button");
    if (row && !row.hasAttribute("data-keep")) close();
  });
  document.addEventListener("click", (e) => isOpen() && !menu.contains(e.target) && close());
  document.addEventListener("keydown", (e) => e.key === "Escape" && isOpen() && close(true));
  menu.addEventListener("focusout", (e) => e.relatedTarget && !menu.contains(e.relatedTarget) && close());

  // ---------- who is signed in ----------
  // The same on every page. The quiz (GET /api/me, then each answer) and the arena (its own
  // /api/me) tell the menu through IANav.setMe; it keeps the last word in this browser, so the
  // other pages show the player at once without asking a model. Logging out anywhere ends the
  // session (POST /api/logout) and forgets them; the quiz handles its own (IANav.onLogout).
  const KEY = "nav.me";
  const $ = (id) => document.getElementById(id);
  const saved = {
    get() {
      try {
        const m = JSON.parse(localStorage.getItem(KEY));
        return m && typeof m.username === "string" ? m : null;
      } catch {
        return null;
      }
    },
    set(m) {
      try {
        m ? localStorage.setItem(KEY, JSON.stringify(m)) : localStorage.removeItem(KEY);
      } catch {
        /* private mode: this page still shows them */
      }
    },
  };
  function renderMe(m) {
    if (!$("account")) return;
    $("account").hidden = !m;
    if ($("avatar")) $("avatar").hidden = !m;
    if (!m) return;
    const initial = m.username.slice(0, 1).toUpperCase();
    $("who").textContent = m.username;
    $("avatar-lg").textContent = initial;
    if ($("avatar")) $("avatar").textContent = initial;
    $("who-score").textContent = m.answered != null ? `${m.score} right of ${m.answered} answered` : "";
  }
  // user: {username} or null; progress: {answered, score} when known (else the last one kept)
  function setMe(user, progress) {
    const was = saved.get();
    const m = user?.username
      ? { username: user.username, ...(progress ? { answered: progress.answered, score: progress.score } : was?.username === user.username ? { answered: was.answered, score: was.score } : {}) }
      : null;
    saved.set(m);
    renderMe(m);
  }
  const nav = (window.IANav = { setMe, onLogout: null });
  renderMe(saved.get());
  // another tab logged in or out
  window.addEventListener("storage", (e) => e.key === KEY && renderMe(saved.get()));
  $("logout")?.addEventListener("click", async () => {
    if (nav.onLogout) return nav.onLogout();
    try {
      await (window.IAStatus?.api ? window.IAStatus.api("/api/logout", { method: "POST", body: {} }) : fetch("/api/logout", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" }));
    } finally {
      setMe(null);
    }
  });

  // ---------- scrolling, on a phone ----------
  // The bar steps aside as the reader scrolls down, as the browser's own toolbars do, and comes
  // back as soon as they scroll up. It stays near the top of the page, while its menu is open or
  // has focus, and through the bounce at the end of the page.
  const bar = document.querySelector(".topnav");
  const phone = window.matchMedia("(max-width: 760px)");
  let lastY = Math.max(0, window.scrollY), travel = 0, away = false;
  const setAway = (v) => {
    if (v === away) return;
    away = v;
    document.documentElement.classList.toggle("nav-away", v);
  };
  function onScroll() {
    const y = Math.max(0, window.scrollY);
    const dy = y - lastY;
    lastY = y;
    const end = y + window.innerHeight >= document.documentElement.scrollHeight - 2;
    if (!phone.matches || !bar || isOpen() || menu.contains(document.activeElement) || y < bar.offsetHeight) {
      travel = 0;
      return setAway(false);
    }
    if (end || !dy) return;
    if (Math.sign(dy) !== Math.sign(travel)) travel = 0;
    travel += dy;
    if (travel > 24) setAway(true);
    else if (travel < -24) setAway(false);
  }
  phone.addEventListener("change", onScroll);
  menu.addEventListener("focusin", () => setAway(false));

  // The page keeps its place. Pages here repaint live (/info redraws a dozen sections every few
  // seconds) and a section above the reader that grows or shrinks pushes what they are reading
  // up or down. Browsers with scroll anchoring hold it still; Safari has none, so here the
  // element at the top of the view is noted as the page scrolls, and when the page's size
  // changes the view moves with it.
  const main = document.querySelector("main");
  const anchoring = main && window.ResizeObserver && !CSS.supports("overflow-anchor", "auto");
  let chain = [], pickedAt = 0;
  const pinned = (el) => {
    for (; el && el !== document.body; el = el.parentElement) {
      const p = getComputedStyle(el).position;
      if (p === "sticky" || p === "fixed") return el;
    }
    return null;
  };
  function pick() {
    chain = [];
    pickedAt = window.scrollY;
    if (pickedAt < 1) return;
    // just under whatever stays on screen (the bar, a sticky row): those don't move with the page
    let y = 4, el = null;
    for (let i = 0; i < 4; i++) {
      el = document.elementFromPoint(window.innerWidth / 2, y);
      const stuck = pinned(el);
      if (!stuck) break;
      y = stuck.getBoundingClientRect().bottom + 4;
      el = null;
    }
    // from the deepest element out: a repaint may replace the inner ones, the outer ones stay
    for (; el && main.contains(el); el = el.parentElement) chain.push([el, el.getBoundingClientRect().top]);
  }
  function hold() {
    // the page scrolled itself (a script, a jump to a link): that is where the reader is going
    if (Math.abs(window.scrollY - pickedAt) > 1) return pick();
    const hit = chain.find(([el]) => el.isConnected);
    const dy = hit ? hit[0].getBoundingClientRect().top - hit[1] : 0;
    if (Math.abs(dy) >= 1) {
      lastY += dy; // not the reader scrolling: the bar stays as it is
      window.scrollBy(0, dy);
    }
    pick();
  }
  if (anchoring) {
    const ro = new ResizeObserver(hold);
    ro.observe(main);
    for (const c of main.children) ro.observe(c);
  }

  let ticking = false;
  window.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      onScroll();
      if (anchoring) pick();
    });
  }, { passive: true });

  // inspector.js has run by now (every script here is deferred): no inspector, no switch for it
  document.addEventListener("DOMContentLoaded", () => {
    if (!window.IA?.inspector) document.getElementById("activity-btn")?.setAttribute("hidden", "");
  });
})();
