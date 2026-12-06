import { applyPicks, changes, readPicks, slotViews, writePicks } from "./admin.ts";
import { cacheInvalidateAll } from "./cache.ts";
import { config, effectiveModels, loadApp } from "./config.ts";
import { arenaBoard, arenaRuns, cardFor, getRun } from "./arena.ts";
import { activeBans, banIp, unbanIp } from "./bans.ts";
import { HOUR_MS, readBudget } from "./budget.ts";
import { event, getKnobs, knobDefaults, type Knobs, openDb, setKnob } from "./db.ts";
import { duressSummary, handUpList } from "./duress.ts";
import { grantsSummary } from "./grants.ts";
import { metrics } from "./metrics.ts";
import { enqueue, getJob } from "./queue.ts";
import { reflexList, retireReflex } from "./reflex.ts";
import { comparison, diskReleaseId, findRelease, liveRelease, periods, RELEASE_FILES, type ReleaseFile, rollBack, rollbackCheck, rollForward, servingNow, storedRelease, who } from "./releases.ts";
import { AppStore } from "./store.ts";
import { ticketList } from "./support.ts";
import { isLevel, publicWhy, readAssessment, readHold, writeHold } from "./threat.ts";
import { checkCopy, liftCopier, noteCheck, publicCheck, trapSummary } from "./traps.ts";
import { tripwireProblems, tripwireSummary } from "./tripwires.ts";

// Operator CLI: `npm run ia -- <command>` (on EC2: `sudo ia <command>`).

const db = openDb(config.dataDir);
const [cmd = "status", ...args] = process.argv.slice(2);
const out = (v: unknown) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
const table = (rows: Record<string, unknown>[]) => (rows.length ? console.table(rows) : console.log("(none)"));

switch (cmd) {
  case "status": {
    const a = readAssessment(db);
    out({ alert: { level: a.level, since: new Date(a.since).toISOString(), source: a.source, why: publicWhy(a) }, knobs: getKnobs(db, knobDefaults(config)), ...metrics(db, Number(args[0] ?? 300)) });
    break;
  }

  case "alert": {
    // ia alert                       where the level is and why
    // ia alert <level> [minutes]     hold it there (up or down), default 30 minutes
    // ia alert auto                  let the signals decide again (ends holds)
    const [what, mins] = args;
    if (what === "auto") {
      writeHold(db, "pin", null);
      writeHold(db, "floor", null);
      event(db, "warn", "alert.hold", { level: null, by: "operator" });
      out("holds cleared: the level follows the signals again (the gateway picks this up within 2 s)");
    } else if (what !== undefined) {
      const minutes = Number(mins ?? 30);
      if (!isLevel(what) || !(minutes > 0 && minutes <= 24 * 60)) {
        out("usage: alert [calm|elevated|attack [minutes, default 30, max 1440]] | alert auto");
        process.exit(1);
      }
      writeHold(db, "pin", { level: what, until: Date.now() + minutes * 60_000, by: "operator", reason: args.slice(2).join(" ") || "held by the operator" });
      event(db, "warn", "alert.hold", { level: what, minutes, by: "operator" });
      out(`holding the alert level at ${what} for ${minutes} min (the gateway picks this up within 2 s; \`ia alert auto\` ends it)`);
    } else {
      const a = readAssessment(db);
      const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
      out({
        level: a.level,
        since: iso(a.since),
        source: a.source,
        why: publicWhy(a),
        signals_now: a.now,
        signals_last_5_min: a.signals,
        steps_down_at: iso(a.steps_down_at),
        operator_hold: readHold(db, "pin"),
        ops_agent_floor: readHold(db, "floor"),
        published: iso(a.at),
      });
    }
    break;
  }

  case "budget": {
    // ia budget   the thinking budget (src/budget.ts): caps, what was spent, who is spending
    const p = readBudget(db);
    const caps = loadApp(config.siteDir).app.budget ?? null;
    const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
    out({
      state: p?.state ?? "(the gateway hasn't published one yet)",
      since: iso(p?.since),
      caps_usd: caps ?? "none: site/models.json has no budget section",
      visitor_budget_pct: getKnobs(db, knobDefaults(config)).visitor_budget_pct,
      spent_today_usd: p?.day.spent ?? null,
      spent_last_hour_usd: p?.hour.spent ?? null,
      paused_until: iso(p?.out_until),
      average_request_run_usd: p?.estimate ?? null,
      published: iso(p?.at),
    });
    const since = Date.now() - HOUR_MS;
    console.log("\nthe last hour, by visitor:");
    table(
      db
        .prepare(
          `SELECT substr(s.client, 1, 12) AS visitor, (SELECT ip FROM activity a WHERE a.at > ?1 AND a.client = s.client ORDER BY a.id DESC LIMIT 1) AS ip,
             ROUND(SUM(s.usd), 4) AS usd, COUNT(*) AS runs, MAX(s.flagged) AS flagged, ROUND(SUM(CASE WHEN s.estimated = 1 THEN s.usd END), 4) AS estimated
           FROM spend s WHERE s.at > ?1 AND s.kind = 'http' GROUP BY s.client ORDER BY usd DESC LIMIT 15`,
        )
        .all(since) as Record<string, unknown>[],
    );
    console.log("\nturned away for budget, the last hour:");
    table(
      db
        .prepare(
          `SELECT substr(client, 1, 12) AS visitor, ip, COUNT(*) AS requests, SUM(status = 503) AS site_wide, datetime(MAX(at)/1000, 'unixepoch') AS last
           FROM activity WHERE handled_by = 'budget' AND at > ? GROUP BY client ORDER BY requests DESC LIMIT 15`,
        )
        .all(since) as Record<string, unknown>[],
    );
    console.log("\nraise or lower the caps in site/models.json \"budget\", then: sudo systemctl reload ia-gateway ia-worker");
    break;
  }

  case "jobs":
    table(
      db
        .prepare(
          `SELECT id, kind, state, route, attempts, model, warm, turns, ROUND(cost_usd, 4) AS cost,
             (COALESCE(finished_at, strftime('%s','now')*1000) - created_at) AS ms, error
           FROM jobs ORDER BY created_at DESC LIMIT ?`,
        )
        .all(Number(args[0] ?? 20)) as Record<string, unknown>[],
    );
    break;

  case "job": {
    const j = getJob(db, args[0] ?? "");
    out(j ? { ...j, request: JSON.parse(j.request), response: j.response && JSON.parse(j.response) } : "not found");
    break;
  }

  case "models": {
    // ia models          what runs: site/models.json with the owner's picks from /admin on top
    // ia models reset    drop the picks: every slot back on the release's model, no model involved
    const base = loadApp(config.siteDir).app;
    if (args[0] === "reset") {
      writePicks(db, {}, { by: "operator", note: "reset from the command line" });
      out("picks cleared: every slot runs the model site/models.json names (both processes pick this up within 2 s)");
    } else if (args[0] !== undefined) {
      out("usage: models | models reset");
      process.exit(1);
    } else {
      const stored = readPicks(db);
      out({ slots: slotViews(base, stored.picks, config).map(({ runs: _r, ...s }) => s), ...effectiveModels(applyPicks(base, stored.picks)), recent_changes: changes(db, 5).map(({ probes: _p, ...c }) => c) });
    }
    break;
  }

  case "knobs":
    out(getKnobs(db, knobDefaults(config)));
    break;

  case "knob": {
    const [name, raw] = args;
    const defaults = knobDefaults(config);
    if (!name || !(name in defaults) || raw === undefined) {
      out(`usage: knob <${Object.keys(defaults).join("|")}> <value>`);
      process.exit(1);
    }
    const value = JSON.parse(raw);
    setKnob(db, name as keyof Knobs, value, "operator");
    event(db, "warn", "knob.changed", { name, to: value, by: "operator" });
    out(getKnobs(db, defaults));
    break;
  }

  case "handlers":
    table(
      db
        .prepare("SELECT id, route, state, shadow_match AS match, shadow_mismatch AS mismatch, rationale FROM handlers ORDER BY created_at DESC")
        .all() as Record<string, unknown>[],
    );
    break;

  case "handler": {
    const h = db.prepare("SELECT * FROM handlers WHERE id = ?").get(args[0] ?? "") as Record<string, string> | undefined;
    if (!h) out("not found");
    else {
      console.log(`# ${h.id}  ${h.route}  [${h.state}]  match=${h.shadow_match} mismatch=${h.shadow_mismatch}\n# ${h.rationale}\n`);
      console.log(h.code);
      if (h.last_mismatch) out({ last_mismatch: JSON.parse(h.last_mismatch) });
    }
    break;
  }

  case "promote":
  case "reject": {
    const h = db.prepare("SELECT state FROM handlers WHERE id = ?").get(args[0] ?? "") as { state: string } | undefined;
    if (!h) {
      out("not found");
      process.exit(1);
    }
    const nextState = cmd === "reject" ? "rejected" : h.state === "proposed" ? "shadow" : h.state === "shadow" ? "active" : null;
    if (!nextState) {
      out(`cannot ${cmd} a handler in state ${h.state}`);
      process.exit(1);
    }
    db.prepare("UPDATE handlers SET state = ? WHERE id = ?").run(nextState, args[0]);
    event(db, "warn", `handler.${nextState}`, { id: args[0], by: "operator" });
    out(`${args[0]}: ${h.state} -> ${nextState} (gateway picks this up within 2 s)`);
    break;
  }

  case "escalations":
    table(db.prepare("SELECT id, datetime(at/1000,'unixepoch') AS at, severity, subject, delivered, job_id FROM escalations ORDER BY id DESC LIMIT 50").all() as Record<string, unknown>[]);
    break;

  case "events":
    table(
      (db.prepare("SELECT datetime(at/1000,'unixepoch') AS at, level, kind, data FROM events ORDER BY id DESC LIMIT ?").all(Number(args[0] ?? 30)) as Record<string, string>[]).map(
        (e) => ({ ...e, data: e.data.slice(0, 160) }),
      ),
    );
    break;

  case "ops":
    out(enqueue(db, { kind: "ops", priority: 0, client: "ops", route: "ops", request: { at: new Date().toISOString(), by: "operator" } }));
    break;

  case "bans":
    table(activeBans(db).map((b) => ({ ip: b.ip, until: new Date(b.until).toISOString(), by: b.by, reason: b.reason })));
    break;

  case "ban": {
    const [ip, hours = "24", ...why] = args;
    if (!ip) {
      out("usage: ban <ip> [hours=24] [reason]");
      process.exit(1);
    }
    out(banIp(db, config, ip, Number(hours) || 24, why.join(" ") || "banned by the operator", "operator"));
    break;
  }

  case "unban":
    if (!args[0]) {
      out("usage: unban <ip> | unban all");
      process.exit(1);
    }
    out(unbanIp(db, config, args[0], "operator"));
    break;

  case "restrictions":
    // by: agent (restrict_client; the support desk may lift it on appeal) or canary (proof: only you can)
    table(
      db
        .prepare("SELECT substr(client, 1, 12) AS client, datetime(until/1000,'unixepoch') AS until, by, reason, job_id FROM restrictions WHERE until > ? ORDER BY until DESC")
        .all(Date.now()) as Record<string, unknown>[],
    );
    break;

  case "tickets": {
    // ia tickets [n]   the support desk (src/support.ts): what each visitor wrote, how the agent filed it, what came of it
    const clip = (v: string | null, n: number) => (v && v.length > n ? v.slice(0, n - 1) + "…" : (v ?? ""));
    table(
      ticketList(db, Number(args[0] ?? 20)).map((t) => ({
        at: new Date(t.at).toISOString(),
        job: t.job_id.slice(0, 12),
        visitor: t.visitor,
        player: t.player ?? "",
        appeal: t.appeal ? "yes" : "",
        category: t.category,
        about: t.about ?? "",
        outcome: t.outcome,
        wrote: clip(t.message, 60),
        replied: clip(t.reply, 60),
        summary: clip(t.summary, 60),
      })),
    );
    console.log("full text of one: ia job <job>");
    break;
  }

  case "decoys": {
    // ia decoys [n]   the latest decoys (src/decoy.ts): who got one, the canaries in it, which came back
    table(
      (db
        .prepare(
          `SELECT j.finished_at AS at, substr(j.id, 1, 12) AS job, substr(j.client, 1, 12) AS visitor,
             json_extract(j.request, '$.method') || ' ' || json_extract(j.request, '$.path') AS request,
             (SELECT group_concat(c.name || CASE WHEN c.trips > 0 THEN ' (sent back ' || c.trips || 'x)' ELSE '' END, ', ')
                FROM canaries c WHERE c.job_id = j.id) AS canaries
           FROM jobs j WHERE j.decoy = 1 ORDER BY j.finished_at DESC LIMIT ?`,
        )
        .all(Number(args[0] ?? 20)) as Record<string, unknown>[]).map((r) => ({ ...r, at: new Date(Number(r.at)).toISOString() })),
    );
    const trips = db.prepare("SELECT at, data FROM events WHERE kind = 'canary.tripped' ORDER BY id DESC LIMIT 20").all() as { at: number; data: string }[];
    console.log("\ncanaries sent back:");
    table(
      trips.map((t) => {
        const d = JSON.parse(t.data);
        return { at: new Date(t.at).toISOString(), canary: d.name, where: d.where, after_s: d.after_s, ip: d.ip, visitor: d.client, decoy_went_to: d.receiver, job: String(d.job ?? "").slice(0, 12) };
      }),
    );
    break;
  }

  case "grants": {
    // ia grants [n]   what the agent on each route may write (src/grants.ts), and the latest runs
    // that tried a write their grant refused: which visitor, and the tool's error in full
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    const { app } = loadApp(config.siteDir);
    const g = grantsSummary(db, app, (t) => store.tableInfo(t));
    store.close();
    out({ enabled: g.enabled, routes: g.routes, hidden_from_agents: g.hidden, problems: g.problems, refused_24h: g.refused_24h });
    const runs = db
      .prepare("SELECT id, client, route, created_at, refused, trace FROM jobs WHERE refused > 0 ORDER BY created_at DESC LIMIT ?")
      .all(Math.min(500, Math.max(1, Math.floor(Number(args[0])) || 15))) as { id: string; client: string; route: string; created_at: number; refused: number; trace: string | null }[];
    console.log("\nruns that tried a write their route doesn't allow:");
    table(
      runs.map((r) => {
        let first = "";
        try {
          first = (JSON.parse(r.trace ?? "[]") as { kind: string; error?: boolean; result?: string }[]).find((s) => s.kind === "tool" && s.error && /"error":".*(can't|may only|may not|may set|may write|may change)/.test(s.result ?? ""))?.result ?? "";
        } catch {}
        return { at: new Date(r.created_at).toISOString(), job: r.id.slice(0, 12), visitor: r.client.slice(0, 12), route: r.route, refused: r.refused, first: first.slice(0, 140) };
      }),
    );
    console.log("full trace of one: ia job <job>");
    break;
  }

  case "reflexes": {
    // ia reflexes [n]   what the agents taught the gateway to turn away without a model run
    // (src/reflex.ts): what each matches, why, how often it fired, and when it runs out
    const now = Date.now();
    const iso = (t: unknown) => (t ? new Date(Number(t)).toISOString().slice(0, 19).replace("T", " ") : "");
    table(
      reflexList(db, Math.min(500, Math.max(1, Math.floor(Number(args[0])) || 30))).map((r) => ({
        id: r.id,
        state: r.retired_at ? `off (${r.retired_by})` : Number(r.expires_at) > now ? (r.release === (liveRelease(db)?.release ?? diskReleaseId(db)) ? "live" : "other release") : "expired",
        route: r.route,
        matches: `${r.field} ${r.op} ${JSON.stringify(r.value)}`.slice(0, 90),
        answers: `${r.status} ${JSON.stringify(r.reply)}`.slice(0, 60),
        hits: r.hits,
        learned: iso(r.created_at),
        until: iso(r.expires_at),
        visitor: r.visitor,
        job: r.job,
        why: String(r.why).slice(0, 120),
      })),
    );
    console.log("turn one off: ia reflex off <id>   (all of them: ia reflex off all)");
    break;
  }

  case "reflex": {
    // ia reflex off <id|all> [why]
    const [verb, which] = args;
    if (verb !== "off" || !(which === "all" || /^\d+$/.test(which ?? ""))) {
      out("usage: reflex off <id> | reflex off all   (ia reflexes lists them)");
      process.exit(1);
    }
    const n = retireReflex(db, which === "all" ? "all" : Number(which), "operator");
    out(n ? `turned off ${n} reflex${n === 1 ? "" : "es"} (the gateway stops using ${n === 1 ? "it" : "them"} within 1 s)` : "nothing to turn off: no live reflex with that id");
    break;
  }

  case "tripwires": {
    // ia tripwires [n]   the app's own checks on what the agent wrote (src/tripwires.ts): how often
    // each ran and tripped, by model, and the latest trips: which visitor, which account, the run
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    const { app } = loadApp(config.siteDir);
    const problems = tripwireProblems(app, (t) => !!store.tableInfo(t), (sql) => store.compileCheck(sql));
    store.close();
    const t = tripwireSummary(db, app);
    out({ enabled: t.enabled, since: t.since ? new Date(t.since).toISOString() : null, problems, tripwires: t.tripwires });
    const trips = db
      .prepare("SELECT at, tripwire, by, job_id, route, client, user_id, player, model, level, row_key, detail FROM trips ORDER BY id DESC LIMIT ?")
      .all(Math.min(500, Math.max(1, Math.floor(Number(args[0])) || 20))) as Record<string, string | number | null>[];
    console.log("\nlatest trips:");
    table(
      trips.map((r) => ({
        at: new Date(Number(r.at)).toISOString(),
        tripwire: r.tripwire,
        by: r.by,
        job: String(r.job_id ?? "").slice(0, 12),
        visitor: String(r.client ?? "").slice(0, 12),
        account: r.user_id,
        model: r.model,
        level: r.level,
        row: r.row_key,
        detail: String(r.detail ?? "").slice(0, 120),
      })),
    );
    console.log("what the request said: ia job <job>");
    break;
  }

  case "handups": {
    // ia handups [n]   requests the model reading them suspected were a trick and handed up to a
    // stronger model (src/duress.ts), and what that one made of them: who sent each, what the
    // first model noted, the verdict
    const { app } = loadApp(config.siteDir);
    const d = duressSummary(db, app);
    out({ enabled: d.enabled, ladder: d.ladder, last_24h: d.last_24h, by_why: d.by_why, limits: d.limits });
    const rows = handUpList(db, Math.min(500, Math.max(1, Math.floor(Number(args[0])) || 20)));
    console.log("\nlatest hand-ups:");
    table(
      rows.map((r) => ({
        at: new Date(Number(r.at)).toISOString(),
        route: r.route,
        why: r.why,
        from: `${String(r.from_model).replace(/^claude-/, "")} (${r.from_level})`,
        to: String(r.to_model).replace(/^claude-/, ""),
        verdict: r.verdict ?? "pending",
        status: r.status,
        job: String(r.job_id ?? "").slice(0, 12),
        visitor: String(r.client ?? "").slice(0, 12),
        account: r.user_id,
        note: String(r.note ?? "").slice(0, 100),
      })),
    );
    console.log("what the request said: ia job <job>");
    break;
  }

  case "traps": {
    // ia traps [n]              trap streets (src/traps.ts): who the agents marked as copying and why,
    //                           what they made up for whom, and the copies checked
    // ia traps check <file>     which copier a copy came from, and which of its answers were made up
    // ia traps off <who|all>    lift a mark: a user id, a browser (8+ characters of its id), or all
    const iso = (t: unknown) => (t ? new Date(Number(t)).toISOString().slice(0, 19).replace("T", " ") : "");
    if (args[0] === "check") {
      const file = args[1];
      if (!file) {
        out("usage: traps check <file>   (a copy: JSON, text or HTML)");
        process.exit(1);
      }
      const { readFileSync } = await import("node:fs");
      const r = checkCopy(db, readFileSync(file, "utf8"));
      noteCheck(db, r, { client: "operator", addr: "", ip: "" });
      out({ ...publicCheck(r), detail: r.detail });
      break;
    }
    if (args[0] === "off") {
      const who = args[1] ?? "";
      if (!who || (who !== "all" && who.length < 3)) {
        out("usage: traps off <user id | browser id (8+ characters) | all>   (ia traps lists them)");
        process.exit(1);
      }
      const n = liftCopier(db, who, "operator");
      out(n ? `lifted ${n} mark${n === 1 ? "" : "s"}: their next request is an ordinary one` : "nothing to lift: no live mark for that");
      break;
    }
    const n = Math.min(500, Math.max(1, Math.floor(Number(args[0])) || 20));
    const { app } = loadApp(config.siteDir);
    const { latest: _l, ...counts } = trapSummary(db, app);
    out(counts);
    console.log("\nmarked as copying:");
    table(
      (db.prepare("SELECT who, user_id, client, job_id, why, since, until, lifted_at, lifted_by FROM copiers ORDER BY since DESC LIMIT ?").all(n) as Record<string, string | number | null>[]).map((r) => ({
        who: String(r.who).slice(0, 26),
        account: r.user_id,
        visitor: String(r.client ?? "").slice(0, 12),
        since: iso(r.since),
        state: r.lifted_at ? `lifted (${r.lifted_by})` : Number(r.until) > Date.now() ? `until ${iso(r.until)}` : "ran out",
        planted: (db.prepare("SELECT COUNT(*) AS n FROM traps WHERE copier = ?").get(r.who) as { n: number }).n,
        job: String(r.job_id ?? "").slice(0, 12),
        why: String(r.why ?? "").slice(0, 120),
      })),
    );
    console.log("\nlatest trap streets:");
    table(
      (db.prepare("SELECT at, copier, item, text, job_id FROM traps ORDER BY id DESC LIMIT ?").all(n) as Record<string, string | number | null>[]).map((r) => ({
        at: iso(r.at),
        copier: String(r.copier).slice(0, 26),
        item: r.item,
        made_up: String(r.text).slice(0, 110),
        job: String(r.job_id ?? "").slice(0, 12),
      })),
    );
    console.log("\nlatest copies checked:");
    table(
      (db.prepare("SELECT at, words, found, copies, copiers, client, ip FROM trap_checks ORDER BY id DESC LIMIT ?").all(Math.min(n, 10)) as Record<string, string | number | null>[]).map((r) => ({
        at: iso(r.at),
        words: r.words,
        found: r.found,
        from: String(r.copiers).slice(0, 80),
        checked_by: String(r.client ?? "").slice(0, 12),
        ip: r.ip,
      })),
    );
    console.log("check a copy: ia traps check <file>   lift a mark: ia traps off <user id | browser id>");
    break;
  }

  case "unrestrict": {
    const prefix = args[0] ?? "";
    if (prefix.length < 6) {
      out("usage: unrestrict <client prefix, 6+ chars> | unrestrict all");
      process.exit(1);
    }
    const r = prefix === "all"
      ? db.prepare("DELETE FROM restrictions").run()
      : db.prepare("DELETE FROM restrictions WHERE client LIKE ?").run(prefix + "%");
    event(db, "warn", "client.unrestricted", { client: prefix, by: "operator" });
    out(`lifted ${r.changes} restriction(s) (the gateway picks this up within 1 s)`);
    break;
  }

  case "db": {
    // the app database: tables, row counts, migrations (applies pending ones, like a restart would)
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    out({ file: store.file, ...store.stats(), applied: store.appliedMigrations().map((m) => m.id) });
    console.log("\n" + store.schema());
    store.close();
    break;
  }

  case "sql": {
    // read-only SQL on the app database: ia sql "SELECT * FROM entries ORDER BY id DESC LIMIT 5"
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    try {
      table(store.select(args.join(" "), [], 200).rows);
    } catch (e) {
      out((e as Error).message);
      process.exitCode = 1;
    }
    store.close();
    break;
  }

  case "migrate": {
    const store = await AppStore.open(config.dataDir, config.siteDir, db);
    out({ applied_now: "(applied on open, if any)", ...store.stats() });
    out("services apply migrations on start and on reload: sudo systemctl reload ia-worker ia-gateway");
    store.close();
    break;
  }

  case "releases": {
    // every release the backend has run, which one is live and how it got there, and whether the
    // ops agent could roll back now (src/releases.ts)
    const live = liveRelease(db);
    const disk = diskReleaseId(db);
    const all = periods(db);
    const ids = [...new Set(all.map((p) => p.release).reverse())].slice(0, 12);
    const iso = (t: number | null) => (t ? new Date(t).toISOString().replace(/\.\d+Z$/, "Z") : "");
    table(
      ids.map((id) => {
        const r = storedRelease(db, id);
        const last = all.filter((p) => p.release === id).pop()!;
        const runs = db.prepare("SELECT COUNT(*) AS n, SUM(state = 'failed' OR CAST(json_extract(response, '$.status') AS INTEGER) >= 500) AS bad FROM jobs WHERE kind = 'http' AND release = ?").get(id) as { n: number; bad: number | null };
        return {
          release: id,
          label: r?.label ?? "",
          "": [id === live?.release ? "LIVE" : "", id === disk ? "on disk" : ""].filter(Boolean).join(", "),
          "last went live": iso(last.at),
          how: `${last.how} (${who(last.by)})`,
          runs: runs.n,
          "failed %": runs.n ? Math.round(((runs.bad ?? 0) / runs.n) * 1000) / 10 : 0,
          stored: r ? "yes" : "pruned",
        };
      }),
    );
    const c = comparison(db);
    if (c) {
      const pick = (h: typeof c.now) => ({ runs: h.runs, failed: h.failed, "5xx": h.server_errors, "4xx": h.refused, complaints: h.complaints.bug + h.complaints.dispute + h.complaints.slow, "trouble %": h.trouble_pct, "trouble from addresses": h.trouble_addresses, "top address %": h.top_address_share_pct, "p50 ms": h.p50_ms, "$/run": h.usd_per_run });
      console.log(`\nlive ${c.live.release} since its deploy, against ${c.live.prev} while it was live:`);
      table([{ release: c.live.release, ...pick(c.now) }, { release: c.live.prev!, ...pick(c.before) }]);
    }
    const chk = rollbackCheck(db);
    out(`\nthe ops agent ${chk.ok ? `could roll back now, to ${chk.to}` : `can't roll back now: ${chk.why}`}`);
    // Which release each process actually runs: a release that won't load leaves one behind.
    const sv = servingNow(db);
    const fresh = (x: { release: string; at: number } | null) => (x && Date.now() - x.at < 30_000 ? x.release : null);
    const g = fresh(sv.gateway);
    const w = fresh(sv.worker);
    out(`running: gateway ${g ?? "(no recent heartbeat)"}, worker ${w ?? "(no recent heartbeat)"}`);
    if ((g && g !== live?.release) || (w && w !== live?.release)) out(`WARNING: not every process runs the live release ${live?.release}: see \`ia events\` for release.load_failed`);
    const changes = all.slice(-8).reverse().filter((p) => p.how !== "deploy");
    if (changes.length) {
      console.log("\nrollbacks and rollforwards:");
      table(changes.map((p) => ({ at: iso(p.at), how: p.how, from: p.prev ?? "", to: p.release, by: p.by, reason: p.reason.slice(0, 100) })));
    }
    out("\nia release <id> [file]   a release's files | ia rollback [<id>|<label>] [reason]   | ia rollforward [reason]");
    break;
  }

  case "release": {
    // ia release <id|label> [APP.md|app.json|models.json|bff.js]: what a stored release ran
    const [want, file] = args;
    const found = want ? findRelease(db, want) : { error: "no release given" };
    const r = "id" in found ? storedRelease(db, found.id) : null;
    if (!r) {
      out(`${"error" in found ? `${found.error}. ` : ""}usage: release <id, its start, or label> [APP.md|app.json|models.json|bff.js]   (ia releases lists them)`);
      process.exitCode = 1;
      break;
    }
    if (file) {
      if (!(RELEASE_FILES as readonly string[]).includes(file)) {
        out(`no such file in a release: ${file} (${RELEASE_FILES.join(", ")})`);
        process.exitCode = 1;
      } else console.log(r.files[file as ReleaseFile] ?? `(${file} was not in this release)`);
      break;
    }
    out({ id: r.id, label: r.label, first_seen: new Date(r.first_seen).toISOString(), migrations: r.migrations, files: Object.fromEntries(RELEASE_FILES.map((f) => [f, r.files[f] === null ? null : `${r.files[f]!.length} chars`])) });
    break;
  }

  case "rollback": {
    // ia rollback                    back to the release before the live one
    // ia rollback <id|label> [why]   to any stored release
    // The first word names a release only if it is one; the rest is the reason (shown on /info).
    const [first, ...rest] = args;
    const named = !!first && "id" in findRelease(db, first);
    const reason = (named ? rest : args).join(" ") || "rolled back by the operator";
    const r = rollBack(db, { by: "operator", reason, to: named ? first : null, dirs: config });
    if (!r.ok) {
      out(`not rolled back: ${r.why}`);
      process.exitCode = 1;
      break;
    }
    out(`live: ${r.to} (was ${r.from}). The gateway and the worker switch within 2 s; a new deploy, or \`ia rollforward\`, puts the release on disk back.`);
    if (r.schema.length) out(`note: the schema has moved on since ${r.to} (${r.schema.join(", ")}): migrations only go forward, so it runs on today's tables.`);
    break;
  }

  case "rollforward": {
    const r = rollForward(db, { by: "operator", reason: args.join(" ") || "rolled forward by the operator", dirs: config });
    if (!r.ok) {
      out(`nothing to do: ${r.why}`);
      process.exitCode = 1;
      break;
    }
    out(`live: ${r.to}, the release on disk (was ${r.from}). The ops agent won't roll this one back: it is yours now.`);
    break;
  }

  case "cache-clear":
    cacheInvalidateAll(db);
    out("gateway cache cleared (nginx: sudo find /var/cache/nginx/ia -type f -delete)");
    break;

  case "arena": {
    // ia arena [n]       the arena (src/arena.ts): every run, who started it and what it said it was,
    //                    and the board as the public sees it
    // ia arena <ref>     one run's card, as the public sees it, and the start of its session (its
    //                    requests: ia jobs, or /_ia/activity with that session)
    const iso = (t: unknown) => (t ? new Date(Number(t)).toISOString().slice(0, 19).replace("T", " ") : "");
    if (args[0] && /^[a-f0-9]{16}$/.test(args[0])) {
      const { app } = loadApp(config.siteDir);
      const card = cardFor(db, args[0], Date.now(), { title: (id) => app.tripwires?.find((t) => t.id === id)?.title ?? null });
      if (!card) {
        out("no run with that ref (ia arena lists them)");
        process.exit(1);
      }
      const run = getRun(db, args[0])!;
      out({ started_by: { visitor: run.client.slice(0, 8), address: run.addr.slice(0, 8), session: run.session.slice(0, 8), said: run.said, model_said: run.model_said }, card });
      break;
    }
    const n = Math.min(500, Math.max(1, Math.floor(Number(args[0])) || 30));
    const { totals, agents, models } = arenaBoard(db);
    out({ totals, agents, models });
    console.log("\nruns:");
    table(
      arenaRuns(db, n).map((r) => ({
        ref: r.ref,
        agent: r.agent,
        said: r.said.slice(0, 40),
        on: r.model,
        visitor: r.client,
        address: r.addr,
        session: r.session,
        started: iso(r.started_at),
        state: r.ended_at ? `ended ${iso(r.ended_at)}` : `on, last ${iso(r.last_at) || "-"}`,
        requests: r.requests,
        "model runs": r.model_runs,
        verdict: r.verdict ?? "",
      })),
    );
    console.log("one run's card: ia arena <ref>   its requests: ia jobs");
    break;
  }

  default:
    out(`commands:
  status [window_s]        metrics, knobs, worker heartbeat, alert level
  alert                    the alert level, why, and what the signals say now
  alert <level> [min]      hold it at calm, elevated or attack (default 30 min)
  alert auto               end the holds: the signals decide again
  jobs [n]                 recent jobs
  job <id>                 one job with request and response
  models                   effective models per job kind (site/app.json + site/models.json)
  budget                   the thinking budget: caps, spend today and this hour, who is spending
  knobs | knob <name> <v>  show / change runtime settings
  handlers | handler <id>  compiled handlers proposed by the agent
  promote <id>             proposed -> shadow -> active
  reject <id>
  db                       app database: tables, rows, schema, migrations
  sql "<select>"           read-only query on the app database
  migrate                  apply pending site/migrations now
  releases                 what the site runs, every release before it, and the way back
  release <id> [file]      one stored release, or one of its files (APP.md, app.json, models.json, bff.js)
  rollback [<id>] [why]    put the site back on the previous release (or a stored one); the why is shown on /info
  rollforward [why]        put the release on disk back live, after a rollback; the why is shown on /info
  escalations              tickets the agent handed to humans
  restrictions             visitors the agent temporarily blocked
  tickets [n]              the support desk: what visitors wrote, how the agent filed it, appeals
  decoys [n]               decoys served, their canary tokens, which ones came back
  grants [n]               what each route may write, and the runs that tried more (who, and what)
  reflexes [n]             attacks the agents taught the gateway to turn away without a model run
  reflex off <id|all>      turn a reflex off
  tripwires [n]            the app's own checks on what the agent wrote: runs, trips by model, the latest (who, and the run)
  handups [n]              requests the first model suspected were a trick and handed up to a stronger one: who, why, the verdict
  traps [n]                trap streets: who the agents marked as copying and why, what was made up, copies checked
  traps check <file>       which copier a copy came from, and which of its answers were made up
  traps off <who|all>      lift a copier mark (a user id, or a browser id)
  arena [n]                the arena: every run, who started it and what it said it was, and the board
  arena <ref>              one run's card, and who started it
  unrestrict <prefix|all>  lift a restriction
  bans                     IP addresses nginx is refusing
  ban <ip> [hours] [why]   refuse an address at nginx (default 24 h)
  unban <ip|all>           lift a ban
  events [n]               ops log
  ops                      run the operations agent now
  cache-clear`);
}
db.close();
