"use strict";
// The backend's alert level in the nav: Calm, Elevated or Under attack. When the site's
// traffic shows an attack starting, every request goes to a stronger model until things
// have been quiet for a while (src/threat.ts). The link opens the details on /info.
(() => {
  const pill = document.getElementById("alert-pill");
  const text = document.getElementById("alert-pill-text");
  if (!pill || !text) return;
  const NAME = { calm: "Calm", elevated: "Elevated", attack: "Under attack" };
  const short = (m) => (m ? m.replace(/^claude-/, "") : "");

  async function load() {
    try {
      const r = await fetch("/_ia/info/alert", { credentials: "same-origin", headers: { accept: "application/json" } });
      if (!r.ok) return;
      const a = await r.json();
      const level = NAME[a.level] ? a.level : "calm";
      const model = short(a.ladder?.find((l) => l.level === level)?.model);
      pill.className = "alert-pill " + level;
      text.textContent = NAME[level];
      const why = level === "calm" ? "nothing looks like an attack" : (a.why ?? []).join(", ");
      pill.title = `Alert level: ${NAME[level]}${why ? ` (${why})` : ""}.${model ? ` Answers come from ${model}.` : ""} How it works →`;
      pill.setAttribute("aria-label", `Alert level ${NAME[level]}. How it works`);
      pill.hidden = false;
    } catch {
      /* the quiz works without it */
    }
  }
  load();
  setInterval(() => !document.hidden && load(), 20_000);
  document.addEventListener("visibilitychange", () => !document.hidden && load());
})();
