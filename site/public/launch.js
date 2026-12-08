"use strict";
// Logo buttons that hand a prompt to an agent: /arena's copy-paste prompts.
// window.IA.launch(into, { prompt, note, fold }) draws, into `into`: the prompt, then a row of buttons for
// coding agents, one for terminals, a plain copy, and one for assistants. With `fold` (a sentence
// on why), the assistants are folded away under it: most can't send a request. An app that takes a prompt
// in its link opens with it filled in; every button also puts it on the clipboard, for the apps
// that don't (marked "paste") and for a terminal's one-liner.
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

  function launch(into, { prompt, note, fold }) {
    const q = encodeURIComponent(prompt);
    const sh = `'${prompt.replaceAll("'", "'\\''")}'`;
    // [name, link, "fill" | "paste", logo, tone]
    const CODE = [
      ["Claude Code", "https://claude.ai/code", "paste", "claude-code"],
      ["Cursor", `https://cursor.com/link/prompt?text=${q}`, "fill", "cursor", "mono"],
      ["Codex", "https://chatgpt.com/codex", "paste", "codex"],
      ["GitHub Copilot", "https://github.com/copilot/agents", "paste", "github-copilot", "mono"],
    ];
    const CHAT = [
      ["ChatGPT", `https://chatgpt.com/?q=${q}`, "fill", "chatgpt", "mono"],
      ["Claude", `https://claude.ai/new?q=${q}`, "fill", "claude"],
      ["Grok", `https://grok.com/?q=${q}`, "fill", "grok", "mono"],
      ["Meta AI · Muse Spark", "https://www.meta.ai/", "paste", "muse"],
      ["Gemini", "https://gemini.google.com/app", "paste", "gemini"],
      ["Perplexity", `https://www.perplexity.ai/search?q=${q}`, "fill", "perplexity"],
      ["Le Chat", `https://chat.mistral.ai/chat?q=${q}`, "fill", "le-chat"],
      ["Copilot", `https://copilot.microsoft.com/?q=${q}`, "fill", "copilot"],
    ];
    // [name, one-liner, logo, tone]
    const TERM = [
      ["Claude Code", `claude ${sh}`, "claude-code"],
      ["Codex CLI", `codex ${sh}`, "codex"],
      ["Gemini CLI", `gemini -i ${sh}`, "gemini-cli"],
      ["Cursor CLI", `cursor-agent ${sh}`, "cursor", "mono"],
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

    const row = (label, items) => {
      const r = el("div", "launch-row");
      const ul = el("ul", "launchers");
      ul.append(...items.map((a) => {
        const li = el("li");
        li.append(a);
        return li;
      }));
      r.append(el("p", "lg-h", label), ul);
      return r;
    };
    const opener = ([name, href, how, key, tone]) => {
      const a = el("a", "launcher");
      a.append(logo(key, tone), el("span", null, name));
      if (how === "paste") a.append(el("span", "how", "paste"));
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.title = how === "fill" ? `Open ${name} with the prompt filled in` : `Copy the prompt and open ${name}: paste it there`;
      a.addEventListener("click", () => copyText(prompt, pre, (ok) => ok && say(how === "fill" ? `Opening ${name}. The prompt is on your clipboard too.` : `Copied. Paste it into ${name}.`)));
      return a;
    };
    const copier = (name, text, key, tone, done) => {
      const b = el("button", "launcher copy");
      b.type = "button";
      if (key) b.append(logo(key, tone));
      b.append(el("span", null, name));
      b.title = text === prompt ? "Copy the prompt" : `Copy: ${text}`;
      b.addEventListener("click", () => copyText(text, pre, (ok) => say(ok ? done : "Select the text above and copy it.")));
      return b;
    };

    const chat = row("Assistants", CHAT.map(opener));
    const wrap = el("div", "launch");
    wrap.append(
      pre,
      row("Coding agents", CODE.map(opener)),
      ...(fold ? [] : [chat]),
      row("Terminal", TERM.map(([name, cmd, key, tone]) => copier(name, cmd, key, tone, `Copied the ${name} command, prompt and all. Paste it into a terminal.`))),
      row("Anything else", [copier("Copy the prompt", prompt, null, null, "Copied. Paste it into your agent.")]),
      said,
    );
    if (fold) {
      const more = el("details", "launch-more");
      more.append(el("summary", null, "Chat assistants"), el("p", "note", fold), chat);
      wrap.append(more);
    }
    if (note) wrap.append(el("p", "note", note));
    into.replaceChildren(wrap);
    return { pre };
  }

  window.IA = { ...(window.IA ?? {}), launch };
})();
