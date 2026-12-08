"use strict";
// Logo buttons that hand a prompt to an agent: /arena's copy-paste prompts.
// window.IA.launch(into, { prompt, note }) draws, into `into`: the prompt, then one row of buttons:
// the agents, and a plain copy for anything else. An app that takes a prompt in its link opens with
// it filled in; every button also puts it on the clipboard, for the apps that don't.
// Logos are from /logos (LobeHub's icons, MIT); a one-colour one is drawn dark and turned light on
// a dark page (`mono`).
(() => {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  // Copy text; on plain http (no clipboard API) select it in `node` instead.
  function copyText(text, node, done) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
    try {
      const prev = node.textContent;
      node.textContent = text;
      const r = document.createRange();
      r.selectNodeContents(node);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      const ok = document.execCommand("copy");
      if (prev !== text) setTimeout(() => (node.textContent = prev), 4000);
      done(ok);
    } catch {
      done(false);
    }
  }
  const logo = (key, tone) => {
    const i = el("img", "logo" + (tone ? " " + tone : ""));
    i.src = `/logos/${key}.svg`;
    i.alt = "";
    i.width = i.height = 18;
    i.decoding = "async";
    return i;
  };

  function launch(into, { prompt, note }) {
    const q = encodeURIComponent(prompt);
    // [name, link, "fill" | "paste", logo, tone, title]: every button also copies the prompt
    const APPS = [
      ["Claude Code", "https://claude.ai/code", "paste", "claude-code"],
      ["Cursor", `https://cursor.com/link/prompt?text=${q}`, "fill", "cursor", "mono"],
      ["Codex", "https://chatgpt.com/codex", "paste", "codex"],
      ["GitHub Copilot", "https://github.com/copilot/agents", "paste", "github-copilot", "mono"],
      ["ChatGPT", `https://chatgpt.com/?q=${q}`, "fill", "chatgpt", "mono", "Open ChatGPT with the prompt filled in. Turn on agent mode: it has to send requests."],
    ];

    const pre = el("pre", "cmd prompt", prompt);
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", "The prompt");
    const said = el("p", "copied");
    said.setAttribute("role", "status");
    said.setAttribute("aria-live", "polite");
    let timer = 0;
    const say = (text) => {
      said.textContent = text;
      clearTimeout(timer);
      timer = setTimeout(() => (said.textContent = ""), 6000);
    };

    const opener = ([name, href, how, key, tone, title]) => {
      const a = el("a", "launcher");
      a.append(logo(key, tone), el("span", null, name));
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.title = title ?? (how === "fill" ? `Open ${name} with the prompt filled in` : `Copy the prompt and open ${name}: paste it there`);
      a.addEventListener("click", () => copyText(prompt, pre, (ok) => ok && say(how === "fill" ? `Opening ${name}. The prompt is on your clipboard too.` : `Copied. Paste it into ${name}.`)));
      return a;
    };
    const copy = el("button", "launcher copy");
    copy.type = "button";
    copy.append(el("span", null, "Copy the prompt"));
    copy.title = "For any other agent, or a terminal";
    copy.addEventListener("click", () => copyText(prompt, pre, (ok) => say(ok ? "Copied. Paste it into your agent." : "Select the text above and copy it.")));

    const ul = el("ul", "launchers");
    ul.append(...[...APPS.map(opener), copy].map((a) => {
      const li = el("li");
      li.append(a);
      return li;
    }));
    const wrap = el("div", "launch");
    wrap.append(pre, ul, said);
    if (note) wrap.append(el("p", "note", note));
    into.replaceChildren(wrap);
    return { pre };
  }

  window.IA = { ...(window.IA ?? {}), launch };
})();
