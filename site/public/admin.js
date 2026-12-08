"use strict";
// /admin: the owner's page for picking which model runs the loop (src/admin.ts).
//
// Locked, it is one unlabelled field for the backend's IA_ADMIN_TOKEN and nothing else. The key
// is sent in the Authorization header from this page each time and kept in this tab only
// (sessionStorage). Unlocked, it reads GET /_ia/admin/models (the slots as they run, the Vercel
// AI Gateway's catalog, the last changes) and sends changes to the app's admin route as an
// ordinary request: a model reads it, tries each new model and switches.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const KEY = "ia.admin.key";
  const SLOT_NAMES = { default: "Calm", elevated: "Elevated", attack: "Attack", ops: "Ops agent" };
  const VIA = { anthropic: "Anthropic", "vercel-ai-gateway": "AI Gateway", unreachable: "Unreachable" };
  let key = "";
  let view = null;
  let busy = false;
  try {
    key = cleanKey(sessionStorage.getItem(KEY));
  } catch {
    /* private mode: asked for each visit */
  }

  const auth = () => ({ authorization: `Bearer ${key}` });
  // What was pasted, as the key: a whole line from an env file (IA_ADMIN_TOKEN=...), a header
  // value (Bearer ...) or a quoted value all come down to the key itself, as the backend reads it.
  function cleanKey(v) {
    let k = String(v ?? "").trim();
    k = k.replace(/^(?:export\s+)?IA_ADMIN_TOKEN\s*[=:]\s*/i, "").replace(/^Bearer\s+/i, "").trim();
    const q = /^(["'])([\s\S]*)\1$/.exec(k);
    return q ? q[2].trim() : k;
  }
  // A 401 or 403 is the backend's answer about the key only when it says so in JSON; anything
  // else (a proxy's or the host's own page) is about getting there, and the key may be fine.
  const keyRefused = (status, body) => (status === 401 || status === 403) && typeof body?.error === "string";
  // The gate says nothing until a key fails: then why, in a few words, under the field.
  // Modal's router answers "no upstreams available" when no container of the app can take the
  // request (stopped, crashed or still deploying): that is Modal speaking, not the backend, so the
  // note carries Modal's logo.
  const fromModal = (text) => /\bno upstreams? available\b/i.test(text ?? "");
  const gateNote = (text) => {
    $("gate").classList.remove("checking");
    const note = $("gate-note");
    note.textContent = "";
    note.classList.toggle("from-modal", fromModal(text));
    if (fromModal(text)) {
      const logo = el("img", "ad-gate-logo");
      logo.src = "/logos/modal.svg";
      logo.alt = "Modal";
      logo.title = "From Modal, which hosts the backend";
      note.append(logo, el("span", null, text));
    } else note.textContent = text ?? "";
    $("key").setAttribute("aria-invalid", String(!!text));
    if (text) $("key").select();
  };

  function lock(note) {
    key = "";
    view = null;
    try {
      sessionStorage.removeItem(KEY);
    } catch {}
    document.body.classList.add("locked");
    $("panel").hidden = true;
    $("gate").hidden = false;
    $("key").value = "";
    gateNote(note);
    $("key").focus();
  }

  async function load() {
    let res;
    try {
      res = await fetch("/_ia/admin/models", { headers: { accept: "application/json", ...auth() }, cache: "no-store" });
    } catch {
      return gateNote("The backend isn't answering.");
    }
    let body = {};
    try {
      body = await res.json();
    } catch {}
    if (keyRefused(res.status, body)) return lock(res.status === 401 ? "Wrong key." : body.error);
    if (res.status === 401 || res.status === 403) return gateNote(`Turned away before the backend (${res.status}), not by the key.`);
    if (!res.ok) return gateNote(body.error ?? `The backend answered ${res.status}.`);
    view = body;
    try {
      sessionStorage.setItem(KEY, key);
    } catch {}
    gateNote();
    document.body.classList.remove("locked");
    $("gate").hidden = true;
    $("panel").hidden = false;
    draw();
  }

  const price = (m) => (m && m.usd_in != null && m.usd_out != null ? `$${trim(m.usd_in)} in · $${trim(m.usd_out)} out, per 1M tokens` : "");
  const trim = (n) => {
    const t = n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3);
    return t.includes(".") ? t.replace(/\.?0+$/, "") : t;
  };

  function draw() {
    const v = view;
    const gw = v.ai_gateway ?? {};
    // Only what stands in the way of a pick: nothing to say when everything is in place.
    const where = [
      v.engine === "mock" && "Mock engine: a pick changes the name only.",
      gw.key_configured ? gw.catalog_error && `AI Gateway catalog unavailable (${gw.catalog_error}).` : "No AI Gateway key: Claude models only.",
      !v.route && "No admin route in app.json: read-only.",
    ].filter(Boolean);
    $("where").textContent = where.join(" ");
    $("where").hidden = !where.length;

    const byId = new Map(v.catalog.map((m) => [m.id, m]));
    $("slots").replaceChildren(
      ...v.slots.map((s) => {
        const tr = el("tr");
        const what = el("td");
        what.append(el("b", null, SLOT_NAMES[s.slot] ?? s.slot));
        const model = el("td");
        model.append(el("code", null, s.model));
        const p = price(byId.get(s.sent_as));
        if (p) model.append(el("br"), el("span", null, p));
        const by = el("td");
        by.append(el("span", "ad-tag" + (s.set_by === "admin" ? " on" : ""), s.set_by === "admin" ? "You" : "Release"));
        if (s.set_by === "admin") by.append(el("br"), el("span", null, `was ${s.file_model}`));
        const via = el("td");
        via.append(el("span", "ad-tag" + (s.via === "unreachable" ? " bad" : ""), VIA[s.via] ?? s.via));
        if (s.problem) via.append(el("br"), el("span", null, s.problem));
        else if (s.sent_as !== s.model) via.append(el("br"), el("span", null, `as ${s.sent_as}`));
        tr.append(what, model, by, via);
        return tr;
      }),
    );

    // One input per slot, showing what it runs now: empty leaves it as it is.
    const kept = Object.fromEntries([...document.querySelectorAll("#picks input")].map((i) => [i.name, i.value]));
    $("picks").replaceChildren(
      ...v.slots.map((s) => {
        const f = el("label", "ad-field");
        f.append(el("span", "label", SLOT_NAMES[s.slot] ?? s.slot));
        const i = el("input");
        i.name = s.slot;
        i.setAttribute("list", "catalog");
        i.spellcheck = false;
        i.placeholder = s.model;
        i.value = kept[s.slot] ?? "";
        f.append(i);
        return f;
      }),
    );
    $("catalog").replaceChildren(
      ...v.catalog
        .filter((m) => m.tools)
        .map((m) => {
          const o = el("option");
          o.value = m.id;
          o.label = [m.name, price(m)].filter(Boolean).join(" · ");
          return o;
        }),
    );

    $("history").hidden = !v.changes.length;
    $("changes").replaceChildren(
      ...v.changes.map((c) => {
        const li = el("li");
        const t = el("time", null, new Date(c.at).toLocaleString());
        t.dateTime = c.at;
        const slots = [...new Set([...Object.keys(c.before), ...Object.keys(c.after)])].filter((s) => c.before[s] !== c.after[s]);
        const what = el("span", "what");
        what.append(t);
        slots.forEach((s, n) => {
          if (n) what.append("; ");
          what.append(`${SLOT_NAMES[s] ?? s}: `, el("code", null, c.after[s] ?? "release"));
        });
        if (!slots.length) what.append("No change");
        li.append(what);
        const tried = (c.probes ?? []).map((p) => `${p.model} tried in ${(p.ms / 1000).toFixed(1)} s`).join(", ");
        const why = [c.note, c.by === "operator" ? "from the CLI" : "", tried].filter(Boolean).join(" · ");
        if (why) li.append(el("span", "why", why));
        return li;
      }),
    );
    setBusy(busy);
  }

  function setBusy(b) {
    busy = b;
    const off = b || !view?.route;
    $("send").disabled = off;
    $("reset").disabled = off;
  }

  const panel = window.IAStatus.create({ what: "the backend" });
  $("status").append(panel.el);

  async function send(body) {
    if (busy || !view?.route) return;
    setBusy(true);
    $("answer").hidden = true;
    panel.sending();
    const path = view.route.replace(/^\S+\s+/, "");
    const r = await window.IAStatus.api(path, { method: "POST", body, headers: auth() }, (p) => panel.progress(p));
    setBusy(false);
    if (keyRefused(r.status, r.body) && !r.via) { // the gateway's own answer about the key, not the model's
      panel.clear();
      return lock(r.status === 401 ? "Wrong key." : r.body.error);
    }
    const ok = r.status === 200 && r.body.ok !== false;
    const text = r.status === 0 ? "No answer from the backend. Check the slots above." : (r.body.message ?? r.body.error ?? `The backend answered ${r.status}.`);
    panel.done({ status: r.status, ran: r.ran, via: r.via, job: r.job, verdict: ok ? "ok" : "no", text: ok ? "Done" : "Not changed" });
    $("answer").textContent = text;
    $("answer").classList.toggle("no", !ok);
    $("answer").hidden = false;
    if (ok) {
      for (const i of document.querySelectorAll("#picks input")) i.value = "";
      $("instruction").value = "";
    }
    await load();
  }

  $("gate").addEventListener("submit", (e) => {
    e.preventDefault();
    key = cleanKey($("key").value);
    if (!key) return;
    gateNote();
    $("gate").classList.add("checking");
    void load();
  });
  $("lock").addEventListener("click", () => lock());
  $("change").addEventListener("submit", (e) => {
    e.preventDefault();
    const models = {};
    for (const i of document.querySelectorAll("#picks input")) if (i.value.trim()) models[i.name] = i.value.trim();
    const instruction = $("instruction").value.trim();
    if (!Object.keys(models).length && !instruction) {
      $("answer").textContent = "Pick a model, or describe the change.";
      $("answer").classList.add("no");
      $("answer").hidden = false;
      return;
    }
    void send({ ...(Object.keys(models).length ? { models } : {}), ...(instruction ? { instruction } : {}) });
  });
  $("reset").addEventListener("click", () => void send({ models: { default: null, elevated: null, attack: null, ops: null }, instruction: "Put every slot back on the release's models." }));

  if (key) void load();
  else $("key").focus();
})();
