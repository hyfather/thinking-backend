import { cacheInvalidateAll } from "./cache.ts";
import { config, effectiveModels, loadApp } from "./config.ts";
import { activeBans, banIp, unbanIp } from "./bans.ts";
import { HOUR_MS, readBudget } from "./budget.ts";
import { event, getKnobs, knobDefaults, type Knobs, openDb, setKnob } from "./db.ts";
import { metrics } from "./metrics.ts";
import { enqueue, getJob } from "./queue.ts";
import { AppStore } from "./store.ts";
import { isLevel, publicWhy, readAssessment, readHold, writeHold } from "./threat.ts";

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

  case "models":
    out(effectiveModels(loadApp(config.siteDir).app));
    break;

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
    const clip = (v: unknown, n: number) => (typeof v === "string" ? (v.length > n ? v.slice(0, n - 1) + "…" : v) : v ?? "");
    const rows = db
      .prepare(
        `SELECT t.at, substr(t.job_id, 1, 12) AS job, substr(t.client, 1, 8) AS visitor, t.user_id, t.appeal, t.category, t.about_user, t.outcome, t.summary,
                json_extract(j.request, '$.body') AS body, json_extract(j.response, '$.body') AS reply
         FROM tickets t LEFT JOIN jobs j ON j.id = t.job_id ORDER BY t.at DESC LIMIT ?`,
      )
      .all(Number(args[0] ?? 20)) as Record<string, unknown>[];
    const said = (raw: unknown, key: string) => {
      try {
        return (JSON.parse(String(raw)) as Record<string, unknown>)[key];
      } catch {
        return raw;
      }
    };
    table(
      rows.map((r) => ({
        at: new Date(Number(r.at)).toISOString(),
        job: r.job,
        visitor: r.visitor,
        player: r.user_id ?? "",
        appeal: r.appeal ? "yes" : "",
        category: r.category,
        about: r.about_user ?? "",
        outcome: r.outcome,
        wrote: clip(said(r.body, "message"), 60),
        replied: clip(said(r.reply, "reply"), 60),
        summary: clip(r.summary, 60),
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

  case "cache-clear":
    cacheInvalidateAll(db);
    out("gateway cache cleared (nginx: sudo find /var/cache/nginx/ia -type f -delete)");
    break;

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
  escalations              tickets the agent handed to humans
  restrictions             visitors the agent temporarily blocked
  tickets [n]              the support desk: what visitors wrote, how the agent filed it, appeals
  decoys [n]               decoys served, their canary tokens, which ones came back
  unrestrict <prefix|all>  lift a restriction
  bans                     IP addresses nginx is refusing
  ban <ip> [hours] [why]   refuse an address at nginx (default 24 h)
  unban <ip|all>           lift a ban
  events [n]               ops log
  ops                      run the operations agent now
  cache-clear`);
}
db.close();
