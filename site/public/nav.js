"use strict";
// The site's top bar (site/public/nav.css): one labelled menu for every page.
//
//   - The button opens a panel of ordinary links. It closes on a click outside, on Escape (back
//     to the button), when focus leaves it, and when a row is used. The arrow keys, Home and End
//     move between its rows.
//   - The page you are on is marked, in the panel and on the headline button (which then hides).
//   - The inspector's row (site/public/inspector.js drives its switch and count) goes if this
//     page has no inspector; the menu button shows a pulse while a request is with the model.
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

  // inspector.js has run by now (every script here is deferred): no inspector, no switch for it
  document.addEventListener("DOMContentLoaded", () => {
    if (!window.IA?.inspector) document.getElementById("activity-btn")?.setAttribute("hidden", "");
  });
})();
