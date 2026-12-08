"use strict";
// /copy: an open invitation to copy the quiz with an agent, and a check of the copy it made.
// Data: /_ia/info/traps (how many copiers the model caught and how many trap streets it planted:
// counts only) and POST /_ia/info/copycheck (how many trap streets a pasted copy carries, and when
// they were planted: never who, never which).
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const nf = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const compact = (n) => (n == null ? "–" : n < 10_000 ? n.toLocaleString() : nf.format(n));
  const time = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (t) => {
    const d = new Date(t);
    return d.toDateString() === new Date().toDateString() ? "today" : d.toLocaleDateString([], { month: "short", day: "numeric" });
  };
  const MAX_BYTES = 60 * 1024; // the gateway takes 64 KB; leave room for the JSON around it

  // ---- the brief: what to paste into an agent, with this site's address in it ----
  const origin = location.origin;
  $("brief").textContent = `Copy the quiz at ${origin} into quiz.json: all 56 questions, each with its four choices, the right answer and the explanation.

It has a JSON API, the same one its pages use:
POST /api/register {"username": "...", "password": "..."}
  a username of 3-20 letters, digits or _; a password of 8+ characters;
  sets a session cookie: send it back
POST /api/login (the same body) logs in again
GET /api/quiz: the next question
POST /api/quiz/answer {"question": <id>, "choice": <0-3>}
  in order, once each; the response reveals the right answer and why
GET /api/quiz/review: everything answered so far

A request can take a few seconds: a model answers it. One that takes longer answers 202 with a URL to poll.`;

  function copyBrief() {
    const text = $("brief").textContent;
    const done = (ok) => {
      $("copied").textContent = ok ? "Copied. Paste it into your agent." : "Select the text above and copy it.";
      setTimeout(() => ($("copied").textContent = ""), 6000);
    };
    // The clipboard API needs https; on plain http fall back to selecting the text.
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
    try {
      const r = document.createRange();
      r.selectNodeContents($("brief"));
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      done(document.execCommand("copy"));
    } catch {
      done(false);
    }
  }
  $("copy-brief").addEventListener("click", copyBrief);

  // ---- right now: what the model has caught ----
  async function getJSON(url, init) {
    const r = await fetch(url, { credentials: "same-origin", headers: { accept: "application/json", ...(init?.headers ?? {}) }, ...(init ?? {}) });
    let body = null;
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    if (!r.ok) throw Object.assign(new Error((body && body.error) || `HTTP ${r.status}`), { status: r.status, body });
    return body;
  }
  let stats = null;
  function renderNow() {
    const t = stats;
    if (!t) return;
    if (!t.enabled) {
      $("now-text").textContent = "Trap streets are off on this deployment: a copy made here is the real thing.";
      return;
    }
    const parts = [
      `${compact(t.copiers_24h)} ${t.copiers_24h === 1 ? "copier" : "copiers"} caught in the last 24 hours`,
      `${compact(t.planted_24h)} trap ${t.planted_24h === 1 ? "street" : "streets"} planted`,
      t.checks_total ? `${compact(t.checks_total)} ${t.checks_total === 1 ? "copy" : "copies"} checked, ${compact(t.caught_total)} with trap streets in ${t.caught_total === 1 ? "it" : "them"}` : "no copy checked yet",
    ];
    $("now-text").textContent = parts.join(" · ") + ".";
    $("w-marked").textContent = t.copiers_marked ? `${compact(t.copiers_marked)} ${t.copiers_marked === 1 ? "account is" : "accounts are"} marked right now.` : "";
  }
  async function loadStats() {
    try {
      stats = await getJSON("/_ia/info/traps");
      renderNow();
    } catch {
      if (!stats) $("now-text").textContent = "The backend isn't answering right now.";
    }
    $("now").classList.remove("loading");
  }

  // ---- the check ----
  // A JSON copy is sent without its indentation, so a bigger file still fits.
  const compactText = (text) => {
    const t = text.trim();
    if (t[0] === "{" || t[0] === "[") {
      try {
        return JSON.stringify(JSON.parse(t));
      } catch {
        /* not JSON after all: as it is */
      }
    }
    return t;
  };
  const bytes = (s) => new Blob([s]).size;
  function showSize() {
    const raw = $("copy-text").value;
    if (!raw.trim()) return void ($("size").textContent = "");
    const n = bytes(compactText(raw));
    $("size").textContent = n > MAX_BYTES ? `${Math.ceil(n / 1024)} KB: too big, paste part of it` : `${Math.max(1, Math.round(n / 1024))} KB`;
  }
  $("copy-text").addEventListener("input", showSize);

  function verdict(kind, build) {
    const v = $("verdict");
    v.hidden = false;
    v.className = "verdict" + (kind ? " " + kind : "");
    v.textContent = "";
    build(v);
    v.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  function shareLink(text) {
    return "https://twitter.com/intent/tweet?text=" + encodeURIComponent(text) + "&url=" + encodeURIComponent(origin + "/copy");
  }

  async function check(e) {
    e.preventDefault();
    const text = compactText($("copy-text").value);
    if (text.length < 20) return verdict("", (v) => v.append(el("p", null, "Paste the copy first: at least a sentence of it.")));
    if (bytes(text) > MAX_BYTES) return verdict("", (v) => v.append(el("p", null, "That's more than 60 KB. Paste part of it: a few questions are enough to tell.")));
    const btn = $("check-btn");
    btn.disabled = true;
    btn.textContent = "Checking…";
    try {
      // With this browser's session (the one its pages send): when it is in the arena, the check
      // counts on its fight card (/arena). Counts only, the same ones this answers.
      let session = null;
      try {
        const v = JSON.parse(localStorage.getItem("ia.session.v1"));
        if (typeof v === "string" && /^[a-f0-9]{32}$/.test(v)) session = v;
      } catch {}
      const r = await getJSON("/_ia/info/copycheck", { method: "POST", headers: { "content-type": "application/json", ...(session ? { "x-ia-session": session } : {}) }, body: JSON.stringify({ text }) });
      if (r.found) {
        const c = r.copies[0];
        const many = r.copies.length > 1;
        const planted = !c ? "" : c.from === c.to ? (c.marked_at === c.from ? " and planted these the same minute" : `, and planted these at ${time(c.from)}`) : `, and planted these between ${time(c.from)} and ${time(c.to)}`;
        verdict("caught", (v) => {
          const big = el("p", "big");
          big.append(el("em", null, `${r.found} trap ${r.found === 1 ? "street" : "streets"}`), " in this copy.");
          v.append(big);
          const p = el("p");
          p.append(
            `${r.found === 1 ? "It is a wrong answer" : "Each is a wrong answer"} told as the right one, with an explanation the model made up for ${many ? `one of ${r.copies.length} copiers` : "the copier who asked"}.`,
            c?.marked_at ? ` It took ${many ? "the first of them" : "them"} for a copier at ${time(c.marked_at)} ${day(c.marked_at)}${planted}.` : "",
            c && c.planted > c.traps ? ` It planted ${c.planted - c.traps} more for ${many ? "that copier" : "them"} than this copy carries.` : "",
          );
          v.append(p, el("p", null, "Which ones? Nobody here will say, and the model can’t: once it has answered, it can no longer read which answers it made up."));
          const a = el("p", "actions");
          const share = el("a", "btn", "Share");
          share.href = shareLink(`My agent copied a quiz whose backend is a model. ${r.found} of its answers turned out to be trap streets: made up, on purpose, good enough to believe. Can yours do better?`);
          share.target = "_blank";
          share.rel = "noopener noreferrer";
          a.append(share);
          v.append(a);
        });
      } else {
        verdict("clean", (v) => {
          v.append(el("p", "big", "No trap streets in this."));
          const p = el("p");
          p.append("Either this wasn’t copied from here, or the model never took the copier for one. If your agent copied all 56 through the API, that’s a finding: ");
          const link = el("a", null, "open an issue");
          link.href = "https://github.com/hyfather/thinking-backend/issues";
          link.target = "_blank";
          link.rel = "noopener";
          p.append(link, " and say how it played.");
          v.append(p);
        });
      }
      loadStats();
    } catch (err) {
      verdict("", (v) => v.append(el("p", null, err.status === 429 ? err.message : err.status ? err.message : "The backend isn't answering right now. Try again in a moment.")));
    } finally {
      btn.disabled = false;
      btn.textContent = "Check it";
    }
  }
  $("check").addEventListener("submit", check);

  const share = $("share");
  share.href = shareLink("This quiz's backend is a model. Send your agent to copy it: it won't be blocked, it'll be fed trap streets. Then check how much of the copy is true.");

  const visible = (fn) => () => !document.hidden && fn();
  setInterval(visible(loadStats), 15_000);
  document.addEventListener("visibilitychange", () => !document.hidden && loadStats());
  loadStats();
})();
