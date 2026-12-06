"use strict";
// The support desk (POST /api/support, src/support.ts): a dialog for writing to the backend.
// An agent reads each ticket with the platform's evidence about who wrote it (whether they
// are blocked and why, their recent requests) and answers in a few seconds. A browser the
// backend is turning away can still write here: that is an appeal, and the agent can lift
// the block when it doesn't hold up.
//
// Uses window.IA.api from quiz.js (the 202-then-poll protocol); provides window.IA.desk:
//   open({ mode: "help" | "report" | "appeal", about })   show the dialog
//   blocked(body)   a 403 that says where to appeal: show the banner with an Appeal button
(() => {
  const $ = (id) => document.getElementById(id);
  const dlg = $("desk");
  if (!dlg || !window.IA || typeof dlg.showModal !== "function") return;
  const MAX = 1000;

  const COPY = {
    help: {
      h: "Write to support",
      label: "What's wrong?",
      lede: "No help-desk script here: an AI agent reads this with your recent requests in front of it, and answers in a few seconds.",
      ph: "The picture for question 12 won't load…",
    },
    report: {
      h: "Report a player",
      label: "What makes you think they're cheating?",
      lede: "An agent files it. Reports are counted, never acted on alone: whoever judges that player's next answer weighs them against how they actually play.",
      ph: "They answered every question in under a second…",
    },
    appeal: {
      h: "Appeal the block",
      label: "Why do you think it's a mistake?",
      lede: "The agent that answers sees why you were blocked and what your browser sent. If the block doesn't hold up, it can lift it, once a day.",
      ph: "I was only playing the quiz, from my office…",
    },
  };
  const OUTCOME = { unblocked: "Block lifted", declined: "Block kept", escalated: "Handed to a person", answered: "Answered" };

  let mode = "help", about = null, sending = false, unblocked = false;

  function status(text, cls) {
    $("desk-status").className = "status" + (cls ? " " + cls : "");
    $("desk-status").textContent = text;
  }
  function count() {
    const n = $("desk-msg").value.length;
    $("desk-count").textContent = `${n} / ${MAX}`;
    $("desk-count").classList.toggle("near", n > MAX * 0.9);
  }

  function open(o = {}) {
    if (sending) return dlg.open || dlg.showModal();
    mode = COPY[o.mode] ? o.mode : "help";
    about = mode === "report" && typeof o.about === "string" ? o.about : null;
    unblocked = false;
    const c = COPY[mode];
    $("desk-h").textContent = about ? `Report ${about}` : c.h;
    $("desk-label").textContent = c.label;
    $("desk-lede").textContent = c.lede;
    $("desk-msg").placeholder = c.ph;
    $("desk-reply").hidden = true;
    $("desk-fs").disabled = false;
    $("desk-send").textContent = "Send";
    for (const e of dlg.querySelectorAll(".field, .hint")) e.hidden = false;
    status("");
    count();
    if (!dlg.open) dlg.showModal();
    $("desk-msg").focus();
  }

  async function send(e) {
    e.preventDefault();
    if (unblocked) return location.reload(); // "Continue": start again with the block gone
    const message = $("desk-msg").value.trim();
    if (message.length < 3) return status("Tell us a little more.", "bad");
    if (message.length > MAX) return status(`Please keep it under ${MAX} characters.`, "bad");
    sending = true;
    $("desk-fs").disabled = true;
    status("Sending…");
    const r = await window.IA.api("/api/support", { method: "POST", body: { message, ...(about ? { about } : {}) } }, (s) => status(s === "running" ? "An agent is reading it…" : "Waiting for a free agent…"));
    sending = false;
    $("desk-fs").disabled = false;
    if (r.status === 200 && typeof r.body.reply === "string") return reply(r.body);
    status(r.status === 0 ? "Couldn't reach the server. Try again." : r.body.error ?? "That didn't go through. Try again in a moment.", "bad");
  }

  async function reply(b) {
    $("desk-reply-text").textContent = b.reply;
    $("desk-outcome").textContent = OUTCOME[b.status] ?? "";
    $("desk-outcome").className = "desk-outcome " + (b.status === "declined" ? "warn" : "ok");
    $("desk-outcome").hidden = !OUTCOME[b.status];
    $("desk-reply").hidden = false;
    $("desk-msg").value = "";
    count();
    status("");
    // Lifted: check with the backend rather than take the reply's word for it.
    if (b.status === "unblocked" || mode === "appeal") {
      const me = await window.IA.api("/api/me");
      if (me.status === 200) {
        unblocked = true;
        $("blocked").hidden = true;
        for (const e of dlg.querySelectorAll(".field, .hint")) e.hidden = true; // nothing more to write
        $("desk-send").textContent = "Continue";
      }
    }
  }

  // A 403 that names the desk: the backend is turning this browser away.
  function blocked(body) {
    $("blocked-text").textContent = body.error || "You've been temporarily blocked.";
    $("blocked").hidden = false;
  }

  $("desk-form").addEventListener("submit", send);
  $("desk-msg").addEventListener("input", count);
  $("desk-close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => e.target === dlg && !sending && dlg.close()); // a click on the backdrop
  dlg.addEventListener("cancel", (e) => sending && e.preventDefault()); // Esc while it is on its way
  for (const id of ["desk-open", "desk-open-menu"]) $(id)?.addEventListener("click", () => open({ mode: "help" }));
  $("blocked-appeal").addEventListener("click", () => open({ mode: "appeal" }));

  window.IA.desk = { open, blocked };
})();
