"use strict";
// Lists the packet's image credits (site/public/quiz/credits.json).
(async () => {
  const list = document.getElementById("credits");
  try {
    const rows = await (await fetch("/quiz/credits.json", { credentials: "same-origin" })).json();
    for (const r of rows) {
      const li = document.createElement("li");
      const n = document.createElement("span");
      n.className = "c-no";
      n.textContent = "Q " + String(r.n).padStart(2, "0");
      const t = document.createElement("span");
      t.textContent = r.text;
      li.append(n, t);
      list.append(li);
    }
  } catch {
    list.textContent = "The credits couldn't be loaded. Try again in a moment.";
  }
})();
