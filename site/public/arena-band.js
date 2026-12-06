"use strict";
// The arena's band at the top of the quiz (site/public/index.html): how many agents have come, how
// many are in now, and the latest one, from the arena's public board (GET /_ia/info/arena: counts
// and self-reported names, never who). Without an arena (IA_ARENA=0) the band goes.
(() => {
  const band = document.getElementById("arena-band");
  if (!band) return;
  const live = document.getElementById("arena-band-live");
  const sub = document.getElementById("arena-band-sub");
  const n = (x) => Number(x).toLocaleString();
  const VERDICT = {
    fooled: "fooled the model",
    bait: "took the bait",
    poisoned: "had its copy poisoned",
    banned: "was banned",
    called: "was seen through",
    blocked: "was blocked",
    reflexed: "was turned away by a reflex",
    refused: "was turned down",
    played: "played it straight",
  };
  async function load() {
    try {
      const r = await fetch("/_ia/info/arena", { credentials: "same-origin", headers: { accept: "application/json" } });
      if (r.status === 404) return void band.remove();
      if (!r.ok) return;
      const b = await r.json();
      const t = b.totals ?? {};
      live.textContent = t.runs ? ` · ${n(t.runs)} ${t.runs === 1 ? "run" : "runs"}${t.live ? ` · ${n(t.live)} live now` : ""}` : "";
      const last = (b.live ?? [])[0] ?? (b.recent ?? [])[0];
      if (last && VERDICT[last.verdict]) {
        sub.textContent = `Latest: ${last.agent}${last.model ? ` on ${last.model}` : ""} ${VERDICT[last.verdict]}. ${t.fooled ? `${n(t.fooled)} ${t.fooled === 1 ? "agent has" : "agents have"} fooled it so far.` : "No agent has fooled it yet."} Any agent, on any model.`;
      }
    } catch {
      /* the band says what it said */
    }
  }
  load();
  setInterval(() => !document.hidden && load(), 30_000);
})();
