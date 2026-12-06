"use strict";
// The support desk (POST /api/support, src/support.ts): a dialog for writing to the backend.
// An agent reads each ticket with the platform's evidence about who wrote it (whether they
// are blocked and why, their recent requests) and answers in a few seconds. A browser the
// backend is turning away can still write here: that is an appeal, and the agent can lift
// the block when it doesn't hold up. A block for a canary token has no appeal.
//
// Uses window.IA.api from quiz.js (the 202-then-poll protocol); provides window.IA.desk:
//   open({ mode: "help" | "report" | "appeal", about })   show the dialog
//   blocked(body)   a 403 from the backend's block: show the banner, with an Appeal link when
//                   body.appeal says the desk is open to this browser
(() => {
  const $ = (id) => document.getElementById(id);
  if (!window.IA) return;
  const dlg = $("desk");
  const canDialog = !!dlg && typeof dlg.showModal === "function";
  const MAX = 1000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // A 403 that comes from the block: say so, whether or not this browser can show the dialog.
  function blocked(body) {
    $("blocked-text").textContent = body.error || "You've been temporarily blocked.";
    $("blocked-appeal").hidden = !(canDialog && typeof body.appeal === "string");
    $("blocked").hidden = false;
  }

  if (!canDialog) {
    window.IA.desk = { open() {}, blocked };
    for (const id of ["desk-open", "desk-open-menu"]) if ($(id)) $(id).hidden = true;
    return;
  }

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
  const OUTCOME = { unblocked: ["Block lifted", "ok"], declined: ["Block kept", "warn"], escalated: ["Handed to a person", "ok"], answered: ["Answered", "ok"] };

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
  const writing = (on) => {
    for (const e of dlg.querySelectorAll(".field, .hint")) e.hidden = !on; // after a lift there is nothing more to write
  };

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
    writing(true);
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
    $("desk-msg").focus();
  }

  // Is this browser still turned away? Asked of the backend, not taken from the reply.
  async function stillBlocked() {
    for (let i = 0; i < 2; i++) {
      const me = await window.IA.api("/api/me");
      if (me.status !== 403) return false;
      if (i === 0) await sleep(1200);
    }
    return true;
  }

  async function reply(b) {
    let outcome = OUTCOME[b.status] ? b.status : "answered";
    $("desk-reply-text").textContent = b.reply;
    $("desk-msg").value = "";
    count();
    status("");
    if (mode === "appeal" || outcome === "unblocked") {
      $("desk-outcome").hidden = true;
      $("desk-reply").hidden = false;
      status("Checking…");
      const blockedNow = await stillBlocked();
      status("");
      if (!blockedNow) {
        unblocked = true;
        outcome = "unblocked";
        $("blocked").hidden = true;
        writing(false);
        $("desk-send").textContent = "Continue";
      } else if (outcome === "unblocked") outcome = "declined"; // what the agent said, but not what happened
    }
    const [label, tone] = OUTCOME[outcome];
    $("desk-outcome").textContent = label;
    $("desk-outcome").className = "desk-outcome " + tone;
    $("desk-outcome").hidden = false;
    $("desk-reply").hidden = false;
    (unblocked ? $("desk-send") : $("desk-msg")).focus();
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
