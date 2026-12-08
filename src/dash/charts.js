"use strict";
// Small SVG chart kit shared by the admin dashboard (/_ia/dash) and the public
// /info page: time-series charts (stacked area, lines, stacked columns) on one
// y axis, crosshair tooltip listing every series, keyboard support, a table
// view, sparklines, and formatting helpers. Colors come from CSS custom
// properties on the page (--series-1..5, --surface-1, --deemph, ...).
window.IACharts = (() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const SVG = "http://www.w3.org/2000/svg";
  const sv = (tag, attrs = {}) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  const css = (name) => getComputedStyle(document.body).getPropertyValue(name).trim();
  const tableOpen = new Set();

  // ---------- formatting ----------
  const compact = (n) => {
    if (n == null || !isFinite(n)) return "–";
    const a = Math.abs(n);
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
    if (a >= 1e4) return (n / 1e3).toFixed(0) + "K";
    if (a >= 1e3) return Math.round(n).toLocaleString();
    if (a >= 100) return n.toFixed(0);
    if (a >= 10) return n.toFixed(1).replace(/\.0$/, "");
    if (a >= 1) return n.toFixed(2).replace(/\.?0+$/, "");
    if (a === 0) return "0";
    return n.toPrecision(2);
  };
  const ms = (v) => (v == null || !isFinite(v) ? "–" : v < 1 ? "<1 ms" : v < 1000 ? Math.round(v) + " ms" : (v / 1000).toFixed(v < 10_000 ? 1 : 0) + " s");
  const usd = (v) => (v == null ? "–" : v === 0 ? "$0" : v < 0.01 ? "$" + v.toFixed(4) : v < 10 ? "$" + v.toFixed(2) : "$" + Math.round(v).toLocaleString());
  const pct = (v) => (v == null || !isFinite(v) ? "–" : v >= 0.995 && v < 1 ? (v * 100).toFixed(1) + "%" : Math.round(v * 100) + "%");
  const ago = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };

  // ---------- histograms (same buckets as src/observe.ts) ----------
  const BUCKETS = [0.5, 1, 2, 3, 5, 7.5, 10, 15, 25, 50, 75, 100, 150, 250, 500, 750, 1000, 1500, 2500, 5000, 7500, 10000, 15000, 30000, 60000];
  const NB = BUCKETS.length + 1;
  const merge = (hs) => {
    const out = new Array(NB).fill(0);
    let any = false;
    for (const h of hs) if (h) (any = true), h.forEach((v, i) => (out[i] += v));
    return any ? out : null;
  };
  const quantile = (h, q) => {
    if (!h) return null;
    const n = h.reduce((a, b) => a + b, 0);
    if (!n) return null;
    let target = q * n;
    for (let i = 0; i < NB; i++) {
      if (target <= h[i]) {
        const lo = i === 0 ? 0 : BUCKETS[i - 1];
        const hi = i < BUCKETS.length ? BUCKETS[i] : BUCKETS[BUCKETS.length - 1] * 2;
        return lo + (hi - lo) * (h[i] ? target / h[i] : 0);
      }
      target -= h[i];
    }
    return BUCKETS[BUCKETS.length - 1];
  };


  // =====================================================================
  // Chart: time series (stacked area | lines | stacked columns), one y axis
  // =====================================================================
  const tip = (() => {
    let t = document.getElementById("ia-tip");
    if (!t) {
      t = el("div", "tip");
      t.id = "ia-tip";
      t.setAttribute("role", "tooltip");
      t.hidden = true;
      document.body.append(t);
    }
    return t;
  })();
  function showTip(x, y, title, rows) {
    tip.textContent = "";
    tip.append(el("div", "tt", title));
    for (const r of rows) {
      const row = el("div", "row");
      if (r.color) {
        const k = el("span", "key");
        k.style.background = r.color;
        row.append(k);
      } else row.classList.add("nokey");
      row.append(el("b", null, r.value), el("span", null, r.name));
      tip.append(row);
    }
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(window.innerWidth - w - 8, x + 14) + "px";
    tip.style.top = Math.max(8, Math.min(window.innerHeight - h - 8, y - h / 2)) + "px";
  }
  const hideTip = () => (tip.hidden = true);

  function niceTicks(max, n = 4) {
    if (!(max > 0)) return [0, 1];
    const raw = max / n;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    const out = [];
    for (let v = 0; v <= max + step * 0.001; v += step) out.push(+v.toPrecision(6));
    if (out[out.length - 1] < max) out.push(+(out[out.length - 1] + step).toPrecision(6));
    return out;
  }

  function timeLabel(t, span) {
    const d = new Date(t);
    if (span <= 3600_000) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: span <= 600_000 ? "2-digit" : undefined });
    if (span <= 86_400_000) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString(undefined, { hour: "2-digit" });
  }

  // opts: { kind, times, series:[{name, color, values, ref?}], fmt, log, tipExtra?(i) }
  function chart(id, opts) {
    const box = $(id);
    const open = tableOpen.has(id);
    box.textContent = "";
    // legend (always, for >= 2 series) + table toggle
    const legend = el("ul", "legend");
    const groups = new Map(); // series name -> its marks, for legend highlighting
    const highlight = (name) => {
      for (const [n, nodes] of groups) for (const g of nodes) g.classList.toggle("dim", name != null && n !== name);
    };
    if (opts.series.length > 1)
      for (const s of opts.series) {
        const li = el("li");
        const sw = el("span", opts.kind === "lines" || s.ref ? "ln" : opts.kind === "range" ? (s === opts.series[0] ? "pt" : "ln thick") : "sw");
        sw.style.background = s.color;
        li.append(sw, document.createTextNode(s.name));
        if (!s.ref) {
          li.tabIndex = 0;
          li.addEventListener("pointerenter", () => highlight(s.name));
          li.addEventListener("pointerleave", () => highlight(null));
          li.addEventListener("focus", () => highlight(s.name));
          li.addEventListener("blur", () => highlight(null));
        }
        legend.append(li);
      }
    const tb = el("button", "tbtn", open ? "Chart" : "Table");
    tb.type = "button";
    tb.setAttribute("aria-pressed", String(open));
    tb.onclick = () => {
      open ? tableOpen.delete(id) : tableOpen.add(id);
      chart(id, opts);
    };
    legend.append(tb);
    box.append(legend);

    const { times } = opts;
    if (open) {
      const wrap = el("div", "chart-table");
      const t = el("table", "tbl");
      const hr = el("tr");
      hr.append(el("th", null, "Time"));
      for (const s of opts.series) hr.append(el("th", "num", s.name));
      const thead = el("thead");
      thead.append(hr);
      const tbody = el("tbody");
      for (let i = times.length - 1; i >= 0; i--) {
        const r = el("tr");
        r.append(el("td", null, new Date(times[i]).toLocaleString()));
        for (const s of opts.series) r.append(el("td", "num", s.values[i] == null ? "–" : opts.fmt(s.values[i])));
        tbody.append(r);
      }
      t.append(thead, tbody);
      wrap.append(t);
      box.append(wrap);
      return;
    }

    const W = Math.max(220, box.clientWidth), H = opts.height ?? 210;
    const m = { l: 46, r: 64, t: 8, b: 24 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": box.previousElementSibling?.querySelector("h2")?.textContent ?? "" });
    box.append(svg);
    const n = times.length;
    const draw = opts.series.filter((s) => !s.ref);
    const hasData = draw.some((s) => s.values.some((v) => v != null && v > 0));
    if (!n || !hasData) {
      svg.append(sv("line", { class: "baseline", x1: m.l, x2: m.l + iw, y1: m.t + ih, y2: m.t + ih }));
      // in HTML, not the SVG, so a long note wraps on a narrow screen
      const note = el("p", "chart-empty", opts.empty ?? "No data in this range yet");
      note.style.height = m.t + ih + "px";
      box.append(note);
      return;
    }
    const t0 = times[0], t1 = times[n - 1] === t0 ? t0 + 1000 : times[n - 1];
    const X = (t) => m.l + ((t - t0) / (t1 - t0)) * iw;
    // stacked totals
    const stacked = opts.kind === "area" || opts.kind === "columns";
    const tops = draw.map(() => new Array(n).fill(0));
    let maxV = 0;
    for (let i = 0; i < n; i++) {
      let acc = 0;
      draw.forEach((s, k) => {
        const v = s.values[i] || 0;
        acc = stacked ? acc + v : v;
        tops[k][i] = acc;
        maxV = Math.max(maxV, acc);
      });
    }
    for (const s of opts.series) if (s.ref) for (const v of s.values) if (v != null) maxV = Math.max(maxV, v);

    let Y, ticks;
    if (opts.log) {
      const vals = draw.flatMap((s) => s.values).filter((v) => v != null && v > 0);
      const lo = Math.max(0.1, 10 ** Math.floor(Math.log10(Math.min(...vals))));
      const hi = 10 ** Math.ceil(Math.log10(Math.max(...vals) * 1.05));
      ticks = [];
      for (let v = lo; v <= hi * 1.001; v *= 10) ticks.push(+v.toPrecision(3));
      Y = (v) => m.t + ih - ((Math.log10(Math.max(lo, v)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * ih;
    } else {
      ticks = niceTicks(opts.ymax ?? maxV);
      const top = ticks[ticks.length - 1];
      Y = (v) => m.t + ih - (v / top) * ih;
    }
    // grid + y ticks
    for (const v of ticks) {
      const y = Math.round(Y(v)) + 0.5;
      if (v !== ticks[0] || opts.log) svg.append(sv("line", { class: "gridline", x1: m.l, x2: m.l + iw, y1: y, y2: y }));
      const tx = sv("text", { class: "tick", x: m.l - 6, y: y + 4, "text-anchor": "end" });
      tx.textContent = opts.tick ? opts.tick(v) : compact(v);
      svg.append(tx);
    }
    svg.append(sv("line", { class: "baseline", x1: m.l, x2: m.l + iw, y1: m.t + ih + 0.5, y2: m.t + ih + 0.5 }));
    // x ticks: as many as fit without touching (on a phone, often just the two ends)
    const labelW = timeLabel(t1, t1 - t0).length * 6.4 + 20;
    const nx = Math.max(1, Math.min(6, Math.floor(iw / labelW)));
    for (let k = 0; k <= nx; k++) {
      const t = t0 + ((t1 - t0) * k) / nx;
      const tx = sv("text", { class: "tick", x: X(t), y: H - 6, "text-anchor": k === 0 ? "start" : k === nx ? "end" : "middle" });
      tx.textContent = timeLabel(t, t1 - t0);
      svg.append(tx);
    }

    const surface = css("--surface-1");
    if (opts.kind === "range") {
      // Each interval is a thin bar from the low value to the high one with a dot on
      // the low end: honest about gaps (no line is drawn across intervals without data).
      const [lo, hi] = draw;
      const gLo = sv("g", { class: "mark" }), gHi = sv("g", { class: "mark" });
      groups.set(lo.name, [gLo]);
      groups.set(hi.name, [gHi]);
      svg.append(gHi, gLo);
      for (let i = 0; i < n; i++) {
        if (lo.values[i] == null) continue;
        const x = X(times[i]);
        if (hi.values[i] != null && hi.values[i] > lo.values[i]) {
          gHi.append(sv("line", { x1: x, x2: x, y1: Y(lo.values[i]), y2: Y(hi.values[i]), stroke: hi.color, "stroke-width": 4, "stroke-linecap": "round" }));
        }
        gLo.append(sv("circle", { cx: x, cy: Y(lo.values[i]), r: 4, fill: lo.color, stroke: surface, "stroke-width": 2 }));
      }
    } else if (opts.kind === "columns") {
      const slot = iw / n;
      const bw = Math.max(2, Math.min(24, slot - 2));
      for (let i = 0; i < n; i++) {
        let prevTop = 0;
        const segs = [];
        draw.forEach((s, k) => {
          const v = s.values[i] || 0;
          if (v <= 0) return;
          segs.push({ k, y0: prevTop, y1: tops[k][i] });
          prevTop = tops[k][i];
        });
        segs.forEach((g, j) => {
          const yTop = Y(g.y1), yBot = Y(g.y0) - (j > 0 ? 2 : 0); // 2px surface gap between segments
          const h = Math.max(1, yBot - yTop);
          const x = X(times[i]) - bw / 2;
          const last = j === segs.length - 1;
          const r = last ? Math.min(4, h, bw / 2) : 0; // 4px rounded data end, square at the baseline
          const d = `M${x},${yBot}V${yTop + r}${r ? `Q${x},${yTop} ${x + r},${yTop}` : ""}H${x + bw - r}${r ? `Q${x + bw},${yTop} ${x + bw},${yTop + r}` : ""}V${yBot}Z`;
          const seg = sv("path", { d, fill: draw[g.k].color, class: "mark" });
          groups.set(draw[g.k].name, [...(groups.get(draw[g.k].name) ?? []), seg]);
          svg.append(seg);
        });
      }
    } else {
      // A band between two line series (e.g. median to 90th percentile): a wash, drawn first.
      if (opts.band && opts.kind === "lines") {
        const [a, b] = opts.band.map((i) => draw[i]);
        const idx = [];
        for (let i = 0; i < n; i++) if (a.values[i] != null && b.values[i] != null) idx.push(i);
        if (idx.length > 1) {
          const up = idx.map((i, j) => (j ? "L" : "M") + X(times[i]).toFixed(1) + "," + Y(b.values[i]).toFixed(1)).join("");
          const down = [...idx].reverse().map((i) => "L" + X(times[i]).toFixed(1) + "," + Y(a.values[i]).toFixed(1)).join("");
          svg.append(sv("path", { d: up + down + "Z", fill: a.color, "fill-opacity": 0.1, stroke: "none" }));
        }
      }
      draw.forEach((s, k) => {
        const pts = [];
        for (let i = 0; i < n; i++) if (stacked || s.values[i] != null) pts.push([X(times[i]), Y(stacked ? tops[k][i] : s.values[i])]);
        if (!pts.length) return;
        const g = sv("g", { class: "mark" });
        groups.set(s.name, [g]);
        svg.append(g);
        const line = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join("");
        if (opts.kind === "area") {
          const below = k === 0 ? `L${pts[pts.length - 1][0]},${Y(0)}L${pts[0][0]},${Y(0)}Z` : (() => {
            const prev = [];
            for (let i = n - 1; i >= 0; i--) prev.push("L" + X(times[i]).toFixed(1) + "," + Y(tops[k - 1][i]).toFixed(1));
            return prev.join("") + "Z";
          })();
          g.append(sv("path", { d: line + below, fill: s.color, "fill-opacity": 0.14, stroke: "none" }));
        }
        // A lone point has no line to draw: it gets a dot. Otherwise a 2px line, and
        // an end dot with a 2px surface ring.
        if (pts.length > 1) g.append(sv("path", { d: line, fill: "none", stroke: s.color, "stroke-width": s.thin ? 1.5 : 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
        const lp = pts[pts.length - 1];
        g.append(sv("circle", { cx: lp[0], cy: lp[1], r: 4, fill: s.color, stroke: surface, "stroke-width": 2 }));
      });
    }
    // reference series (capacity): gray hairline + direct label
    for (const s of opts.series.filter((x) => x.ref)) {
      const v = s.values[n - 1];
      if (v == null) continue;
      const y = Math.round(Y(v)) + 0.5;
      svg.append(sv("line", { x1: m.l, x2: m.l + iw, y1: y, y2: y, stroke: s.color, "stroke-width": 1 }));
      const label = s.name + " " + (opts.fmt ? opts.fmt(v) : compact(v));
      // in the right margin if it fits there; else over the line's right end
      const fits = label.length * 6.2 < m.r - 6;
      const tx = sv("text", fits ? { class: "tick", x: m.l + iw + 6, y: y + 4 } : { class: "tick", x: m.l + iw, y: y - 5, "text-anchor": "end" });
      tx.textContent = label;
      svg.append(tx);
    }
    // selective direct labels: series end values (<= 4 series, skip collisions)
    if (draw.length <= 4 && opts.kind !== "columns" && opts.kind !== "range") {
      const placed = [];
      draw.forEach((s, k) => {
        const v = stacked ? tops[k][n - 1] : s.values[n - 1];
        if (v == null || (stacked && !(s.values[n - 1] > 0))) return;
        const y = Y(v) + 4;
        if (placed.some((py) => Math.abs(py - y) < 13)) return;
        placed.push(y);
        const tx = sv("text", { class: "endlabel", x: m.l + iw + 8, y });
        tx.textContent = opts.fmt(s.values[n - 1]);
        svg.append(tx);
      });
    }

    // hover / keyboard: crosshair snaps to the nearest point; one tooltip lists every series
    const cross = sv("line", { class: "cross", y1: m.t, y2: m.t + ih, visibility: "hidden" });
    svg.append(cross);
    const hit = sv("rect", { x: m.l, y: m.t, width: iw, height: ih, fill: "transparent", tabindex: 0, "aria-label": "Chart data: use left and right arrow keys" });
    svg.append(hit);
    const dots = opts.kind === "columns" || opts.kind === "range" ? [] : draw.map((s) => svg.insertBefore(sv("circle", { r: 4, fill: s.color, stroke: surface, "stroke-width": 2, visibility: "hidden" }), hit));
    let cur = n - 1;
    const show = (i, cx, cy) => {
      cur = Math.max(0, Math.min(n - 1, i));
      const x = X(times[cur]);
      cross.setAttribute("x1", x);
      cross.setAttribute("x2", x);
      cross.setAttribute("visibility", "visible");
      dots.forEach((d, k) => {
        const v = stacked ? (draw[k].values[cur] > 0 ? tops[k][cur] : null) : draw[k].values[cur];
        d.setAttribute("visibility", v == null ? "hidden" : "visible");
        if (v != null) (d.setAttribute("cx", x), d.setAttribute("cy", Y(v)));
      });
      const rows = opts.series.map((s) => ({ color: s.color, name: s.name, value: s.values[cur] == null ? "–" : opts.fmt(s.values[cur]) }));
      if (opts.tipExtra) rows.push(...opts.tipExtra(cur));
      const r = svg.getBoundingClientRect();
      showTip(cx ?? r.left + (x / W) * r.width, cy ?? r.top + r.height / 2, new Date(times[cur]).toLocaleString(), rows);
    };
    hit.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * W;
      const t = t0 + ((px - m.l) / iw) * (t1 - t0);
      let best = 0;
      for (let i = 1; i < n; i++) if (Math.abs(times[i] - t) < Math.abs(times[best] - t)) best = i;
      show(best, e.clientX, e.clientY);
    });
    const leave = () => (cross.setAttribute("visibility", "hidden"), dots.forEach((d) => d.setAttribute("visibility", "hidden")), hideTip());
    hit.addEventListener("pointerleave", leave);
    hit.addEventListener("blur", leave);
    hit.addEventListener("focus", () => show(cur));
    hit.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") show(cur - 1), e.preventDefault();
      if (e.key === "ArrowRight") show(cur + 1), e.preventDefault();
    });
  }

  // sparkline for a stat tile (de-emphasis hue, latest point in the accent)
  function spark(values) {
    const W = 120, H = 22;
    const s = sv("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" });
    const v = values.filter((x) => x != null);
    if (v.length < 2) return s;
    const max = Math.max(...v, 1e-9), min = Math.min(...v, 0);
    const pts = values.map((x, i) => [(i / (values.length - 1)) * (W - 6) + 1, H - 3 - (((x ?? 0) - min) / (max - min || 1)) * (H - 6)]);
    s.append(sv("path", { d: pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(""), fill: "none", stroke: css("--deemph"), "stroke-width": 1.5 }));
    const l = pts[pts.length - 1];
    s.append(sv("circle", { cx: l[0], cy: l[1], r: 2.5, fill: css("--series-1") }));
    return s;
  }


  // =====================================================================
  // Distribution: one column per bin, with marker lines (percentiles)
  // =====================================================================
  // opts: { bins:[{label, title, n}], markers:[{at (bin index, fractional), label}], unit:[one, many], color, empty }
  function dist(id, opts) {
    const box = $(id);
    box.textContent = "";
    const total = opts.bins.reduce((a, b) => a + b.n, 0);
    const W = Math.max(220, box.clientWidth), H = opts.height ?? 230;
    const m = { l: 34, r: 12, t: 30, b: 24 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": opts.label ?? "" });
    box.append(svg);
    if (!total) {
      svg.append(sv("line", { class: "baseline", x1: m.l, x2: m.l + iw, y1: m.t + ih, y2: m.t + ih }));
      // in HTML, not the SVG, so a long note wraps on a narrow screen
      const note = el("p", "chart-empty", opts.empty ?? "No data in this range yet");
      note.style.height = m.t + ih + "px";
      box.append(note);
      return;
    }
    const n = opts.bins.length, slot = iw / n, bw = Math.max(3, Math.min(24, slot - 2));
    const ticks = niceTicks(Math.max(...opts.bins.map((b) => b.n)), 3).filter((v) => Number.isInteger(v));
    const top = ticks[ticks.length - 1];
    const Y = (v) => m.t + ih - (v / top) * ih;
    for (const v of ticks) {
      const y = Math.round(Y(v)) + 0.5;
      if (v) svg.append(sv("line", { class: "gridline", x1: m.l, x2: m.l + iw, y1: y, y2: y }));
      const tx = sv("text", { class: "tick", x: m.l - 6, y: y + 4, "text-anchor": "end" });
      tx.textContent = compact(v);
      svg.append(tx);
    }
    svg.append(sv("line", { class: "baseline", x1: m.l, x2: m.l + iw, y1: m.t + ih + 0.5, y2: m.t + ih + 0.5 }));
    const color = opts.color ?? css("--series-1");
    const bars = opts.bins.map((b, i) => {
      const x = m.l + i * slot + (slot - bw) / 2;
      const h = b.n ? Math.max(2, m.t + ih - Y(b.n)) : 0;
      const r = Math.min(4, h, bw / 2), y = m.t + ih - h;
      const bar = sv("path", { class: "mark", fill: color, d: h ? `M${x},${m.t + ih}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${m.t + ih}Z` : "" });
      svg.append(bar);
      return bar;
    });
    // x labels: the bin edges that fit
    const every = Math.ceil(46 / slot);
    opts.bins.forEach((b, i) => {
      if (i % every || !b.label) return;
      const tx = sv("text", { class: "tick", x: m.l + i * slot, y: H - 6, "text-anchor": "middle" });
      tx.textContent = b.label;
      svg.append(tx);
    });
    // markers: a hairline through the plot and a label above it
    let lastX = -1e9, row = 0;
    for (const mk of [...(opts.markers ?? [])].filter((k) => k.at != null).sort((a, b) => a.at - b.at)) {
      const x = Math.round(m.l + mk.at * slot) + 0.5;
      row = x - lastX < 78 ? row + 1 : 0;
      lastX = x;
      svg.append(sv("line", { class: "marker", x1: x, x2: x, y1: m.t - 14 + row * 13, y2: m.t + ih }));
      const tx = sv("text", { class: "markerlabel", x: x + 5, y: m.t - 18 + row * 13 + 9 });
      tx.textContent = mk.label;
      svg.append(tx);
    }
    // each column is its own target (the whole slot, not just the painted bar)
    const unit = opts.unit ?? ["run", "runs"];
    let cur = -1;
    const show = (i, e) => {
      cur = Math.max(0, Math.min(n - 1, i));
      bars.forEach((b, k) => b.classList.toggle("dim", k !== cur));
      const b = opts.bins[cur];
      const r = svg.getBoundingClientRect();
      const x = r.left + ((m.l + (cur + 0.5) * slot) / W) * r.width;
      showTip(e?.clientX ?? x, e?.clientY ?? r.top + r.height / 2, b.title, [
        { value: compact(b.n) + " " + (b.n === 1 ? unit[0] : unit[1]), name: pct(b.n / total) + " of all" },
      ]);
    };
    const leave = () => (bars.forEach((b) => b.classList.remove("dim")), hideTip());
    const hit = sv("rect", { x: m.l, y: m.t, width: iw, height: ih + m.b, fill: "transparent", tabindex: 0, "aria-label": "Distribution: use left and right arrow keys" });
    svg.append(hit);
    hit.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect();
      show(Math.floor((((e.clientX - r.left) / r.width) * W - m.l) / slot), e);
    });
    hit.addEventListener("pointerleave", leave);
    hit.addEventListener("blur", leave);
    hit.addEventListener("focus", () => show(cur < 0 ? opts.bins.findIndex((b) => b.n) : cur));
    hit.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") show(cur - 1), e.preventDefault();
      if (e.key === "ArrowRight") show(cur + 1), e.preventDefault();
    });
  }

  // =====================================================================
  // Segmented bar: one whole split into parts, with a legend that carries every share
  // =====================================================================
  // parts: [{ name, color, value }]
  function segbar(id, parts, fmt = compact) {
    const box = $(id);
    box.textContent = "";
    const total = parts.reduce((a, p) => a + p.value, 0);
    const bar = el("div", "segbar");
    const legend = el("ul", "legend seglegend");
    const blocks = [];
    const onDark = (hex) => {
      const c = hex.replace("#", "");
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.36;
    };
    const W = Math.max(220, box.clientWidth);
    parts.forEach((p, i) => {
      const share = total ? p.value / total : 0;
      const li = el("li");
      const sw = el("span", "sw");
      sw.style.background = p.color;
      li.append(sw, document.createTextNode(p.name), el("b", null, total ? pct(share) : "–"));
      li.tabIndex = 0;
      legend.append(li);
      let blk = null;
      if (p.value > 0) {
        blk = el("span", "seg");
        blk.style.flex = `${p.value} 0 0`;
        blk.style.background = p.color;
        if (share * W > 48) {
          blk.textContent = pct(share);
          blk.style.color = onDark(p.color) ? "#fff" : "#141414";
        } else blk.classList.add("bare");
        bar.append(blk);
      }
      blocks.push(blk);
      const on = (e) => {
        blocks.forEach((b, k) => b && b.classList.toggle("dim", k !== i));
        const r = (blk ?? li).getBoundingClientRect();
        showTip(e?.clientX ?? r.left + r.width / 2, e?.clientY ?? r.bottom + 24, p.name, [{ color: p.color, value: fmt(p.value), name: total ? pct(share) + " of the total" : "" }]);
      };
      const off = () => (blocks.forEach((b) => b && b.classList.remove("dim")), hideTip());
      for (const node of [blk, li]) {
        if (!node) continue;
        node.addEventListener("pointermove", on);
        node.addEventListener("pointerleave", off);
      }
      li.addEventListener("focus", () => on());
      li.addEventListener("blur", off);
    });
    if (!total) bar.append(el("span", "seg none", "No requests in this range yet"));
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", parts.map((p) => `${p.name} ${total ? pct(p.value / total) : "0%"}`).join(", "));
    box.append(bar, legend);
  }

  return { el, sv, css, compact, ms, usd, pct, ago, merge, quantile, chart, dist, segbar, spark, showTip, hideTip, BUCKETS };
})();
