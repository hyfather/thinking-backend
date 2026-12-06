// Releases and rollback (src/releases.ts): what counts as a release and when a deploy is recorded,
// the stored copies the processes load an earlier release from, how a release's health is
// counted, every limit the platform holds the ops agent to (fresh deploys only, once, one step
// back, never across a schema change, never on one or two addresses' say-so, never to a release
// that did no better), the operator's commands, what the ops agent and /info are told (counts,
// never who), the tool, the prompts, and the mock ops agent's policy.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { config, loadApp } from "../src/config.ts";
import { type DB, knobDefaults, openDb } from "../src/db.ts";
import { quiz } from "../src/engine/mock.ts";
import { opsSystemPrompt, opsUserMessage } from "../src/prompt.ts";
import {
  BASELINE_MS,
  comparison,
  findRelease,
  health,
  HOUR_MS,
  liveRelease,
  MIN_ADDRESSES,
  noteDisk,
  previousOf,
  readRelease,
  releaseDir,
  releaseId,
  releasesForOps,
  releasesSummary,
  rollBack,
  rollbackCheck,
  rollForward,
  ROLLBACK_WINDOW_MS,
  scrub,
  storedRelease,
  sweepDirs,
} from "../src/releases.ts";
import { runTool, type ToolContext, toolsFor } from "../src/tools.ts";
import type { JobRow } from "../src/types.ts";

process.env.IA_RELEASE_LABEL = "test";
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(path.join(tmpdir(), p));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const freshDb = (): DB => openDb(tmp("releases-test-"));

const SITE = path.resolve(import.meta.dirname, "../site");
const app = loadApp(SITE).app;
// A site directory: the shipped files, with something added to APP.md to make another release.
const site = (o: { extra?: string; migrations?: string[] } = {}) => {
  const d = tmp("rel-site-");
  for (const f of ["APP.md", "app.json", "models.json", "bff.js"]) copyFileSync(path.join(SITE, f), path.join(d, f));
  if (o.extra) appendFileSync(path.join(d, "APP.md"), `\n${o.extra}\n`);
  mkdirSync(path.join(d, "migrations"));
  for (const m of o.migrations ?? ["001_quiz"]) writeFileSync(path.join(d, "migrations", `${m}.sql`), "");
  return d;
};
const release = (d: string) => readRelease(d, path.join(d, "models.json"));

let seq = 0;
// An agent run on a release, finished at `at`.
const run = (db: DB, o: { release: string; at: number; state?: "done" | "failed"; status?: number; client?: string; addr?: string; route?: string; ms?: number; usd?: number; kind?: string }) =>
  db
    .prepare("INSERT INTO jobs (id, kind, state, client, route, request, response, created_at, started_at, finished_at, cost_usd, addr, release) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)")
    .run(String(++seq).padStart(32, "0"), o.kind ?? "http", o.state ?? "done", o.client ?? `v-${o.addr ?? "a"}`, o.route ?? "POST /api/quiz/answer", JSON.stringify({ status: o.status ?? 200 }), o.at - (o.ms ?? 1000) - 50, o.at - (o.ms ?? 1000), o.at, o.usd ?? 0.001, o.addr ?? "a", o.release);
const complaint = (db: DB, o: { at: number; addr: string; category?: string }) =>
  db
    .prepare("INSERT INTO tickets (job_id, at, client, addr, user_id, appeal, category, about_user, summary, outcome) VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, '', 'answered')")
    .run(String(++seq).padStart(32, "t"), o.at, `v-${o.addr}`, o.addr, o.category ?? "bug");

// v1 served healthily for a day, then v2 was deployed an hour ago. Returns the ids and times.
const T0 = Date.UTC(2026, 11, 6, 12);
function twoReleases(db: DB, o: { v2Migrations?: string[] } = {}) {
  const v1 = release(site());
  const v2 = release(site({ extra: "A change of instructions.", migrations: o.v2Migrations }));
  noteDisk(db, v1, T0 - 25 * HOUR_MS);
  for (let i = 0; i < 40; i++) run(db, { release: v1.id, at: T0 - 24 * HOUR_MS + i * 60_000, addr: `a${i % 8}` });
  noteDisk(db, v2, T0 - HOUR_MS);
  return { v1: v1.id, v2: v2.id, deployed: T0 - HOUR_MS };
}
// Trouble on v2 since its deploy: failed runs from `addrs` addresses, and ordinary runs besides.
function trouble(db: DB, v2: string, addrs: number, each = 3) {
  for (let a = 0; a < addrs; a++) for (let i = 0; i < each; i++) run(db, { release: v2, at: T0 - 50 * 60_000 + a * 60_000 + i * 1000, state: "failed", addr: `t${a}` });
  for (let i = 0; i < 10; i++) run(db, { release: v2, at: T0 - 30 * 60_000 + i * 1000, addr: `ok${i}` });
}

describe("what a release is", () => {
  it("is the four files the backend loads, by content: a change to any of them is another release", () => {
    const d = site();
    const r = release(d);
    assert.match(r.id, /^[0-9a-f]{12}$/);
    assert.equal(release(d).id, r.id, "the same files, the same id");
    assert.deepEqual(Object.keys(r.files), ["APP.md", "app.json", "models.json", "bff.js"]);
    assert.deepEqual(r.migrations, ["001_quiz"]);
    assert.equal(r.label, "test");
    for (const f of ["APP.md", "app.json", "models.json", "bff.js"]) {
      const e = site();
      appendFileSync(path.join(e, f), f.endsWith(".json") ? " " : "\n// changed\n");
      assert.notEqual(release(e).id, r.id, `${f} is part of the release`);
    }
    // a file that is missing is not the same as an empty one
    const files = { ...r.files, "bff.js": null };
    assert.notEqual(releaseId(files), releaseId({ ...r.files, "bff.js": "" }));
    // the models file is whichever one the loader reads (IA_MODELS_FILE)
    const m = path.join(tmp("models-"), "models.json");
    writeFileSync(m, readFileSync(path.join(d, "models.json"), "utf8").replace('"effort": "low"', '"effort": "medium"'));
    assert.notEqual(readRelease(d, m).id, r.id);
    // migrations are the schema it expects, not part of its id
    assert.equal(release(site({ migrations: ["001_quiz", "002_more"] })).id, r.id);
    assert.deepEqual(release(site({ migrations: ["001_quiz", "002_more"] })).migrations, ["001_quiz", "002_more"]);
  });

  it("a release on disk for the first time is a deploy; the same one again (a restart, a reload) is not", () => {
    const db = freshDb();
    const v1 = release(site());
    const first = noteDisk(db, v1, 1000);
    assert.deepEqual([first.release, first.how, first.by, first.prev], [v1.id, "deploy", "disk", null]);
    noteDisk(db, v1, 2000);
    noteDisk(db, v1, 3000);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM release_log").get() as { n: number }).n, 1);
    const v2 = release(site({ extra: "v2" }));
    const second = noteDisk(db, v2, 4000);
    assert.deepEqual([second.release, second.prev, second.at], [v2.id, v1.id, 4000]);
    assert.ok(storedRelease(db, v1.id) && storedRelease(db, v2.id), "both kept");
    assert.equal(storedRelease(db, v2.id)!.files["APP.md"], v2.files["APP.md"]);
    assert.equal(previousOf(db, v2.id), v1.id);
  });

  it("a rollback holds across restarts until something new is deployed, which goes live whatever was live", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    assert.equal(rollBack(db, { by: "operator", reason: "testing" }, T0).ok, true);
    assert.equal(liveRelease(db)!.release, v1);
    // a restart: v2 is still what is on disk, and v1 stays live
    noteDisk(db, release(site({ extra: "A change of instructions." })), T0 + 1000);
    assert.equal(liveRelease(db)!.release, v1);
    // a new deploy: live, with the rolled-back-to release as the one before it
    const v3 = release(site({ extra: "v3" }));
    noteDisk(db, v3, T0 + 2000);
    assert.deepEqual([liveRelease(db)!.release, liveRelease(db)!.how, liveRelease(db)!.prev], [v3.id, "deploy", v1]);
    assert.notEqual(v2, v3.id);
  });

  it("a stored release is written out once under the data directory and loads like site/", () => {
    const db = freshDb();
    const data = tmp("rel-data-");
    const d1 = site();
    const d2 = site({ extra: "v2" });
    const v1 = release(d1);
    noteDisk(db, v1, 1000);
    noteDisk(db, release(d2), 2000);
    // the release on disk loads from the site directory itself
    assert.equal(releaseDir(db, { siteDir: d2, dataDir: data }, release(d2).id), d2);
    const dir = releaseDir(db, { siteDir: d2, dataDir: data }, v1.id);
    assert.equal(dir, path.join(data, "releases", v1.id));
    assert.equal(readFileSync(path.join(dir, "APP.md"), "utf8"), v1.files["APP.md"]);
    const loaded = loadApp(dir, path.join(dir, "models.json"));
    assert.equal(loaded.instructions, v1.files["APP.md"]);
    assert.equal(loaded.app.name, "Too Online");
    assert.throws(() => releaseDir(db, { siteDir: d2, dataDir: data }, "0123456789ab"), /not stored/);
    assert.throws(() => releaseDir(db, { siteDir: d2, dataDir: data }, "../../etc"), /not a release id/);
    // copies of releases no longer stored are swept away
    mkdirSync(path.join(data, "releases", "aaaaaaaaaaaa"));
    sweepDirs(db, data);
    assert.ok(!existsSync(path.join(data, "releases", "aaaaaaaaaaaa")));
    assert.ok(existsSync(dir));
  });

  it("keeps the latest releases, and never one that is live, on disk or in the latest log rows", () => {
    const db = freshDb();
    const first = release(site());
    noteDisk(db, first, 1);
    for (let i = 0; i < 59; i++) noteDisk(db, release(site({ extra: `release ${i}` })), 10 + i);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM releases").get() as { n: number }).n;
    assert.equal(n, 51, "the 50 the latest log rows name, and the one before the oldest of them");
    assert.equal(storedRelease(db, first.id), null, "the oldest went");
    assert.ok(storedRelease(db, liveRelease(db)!.release));
  });
});

describe("how a release is doing", () => {
  it("counts failed runs, 5xx answers and complaints as trouble, and how many addresses it came from", () => {
    const db = freshDb();
    const r = "aaaaaaaaaaaa";
    run(db, { release: r, at: 100_000, addr: "x", ms: 1000, usd: 0.002 });
    run(db, { release: r, at: 100_001, addr: "x", state: "failed", ms: 3000 });
    run(db, { release: r, at: 100_002, addr: "y", status: 500, ms: 2000 });
    run(db, { release: r, at: 100_003, addr: "z", status: 422, route: "POST /api/register" });
    run(db, { release: r, at: 100_004, addr: "z", kind: "ops" }); // ops runs aren't requests
    run(db, { release: "bbbbbbbbbbbb", at: 100_005, addr: "w", state: "failed" }); // another release
    run(db, { release: r, at: 999_999, addr: "w", state: "failed" }); // outside the window
    complaint(db, { at: 100_010, addr: "x", category: "bug" });
    complaint(db, { at: 100_011, addr: "q", category: "dispute" });
    complaint(db, { at: 100_012, addr: "q", category: "feedback" }); // not a complaint about the release
    const h = health(db, r, 0, 200_000);
    assert.deepEqual(
      [h.runs, h.failed, h.server_errors, h.refused, h.complaints, h.trouble, h.trouble_pct, h.refused_pct, h.visitors, h.addresses, h.trouble_addresses],
      [4, 1, 1, 1, { bug: 1, dispute: 1, slow: 0 }, 4, 100, 25, 3, 3, 3],
    );
    assert.equal(h.top_address_share_pct, 50, "x: one failed run and one complaint of four");
    assert.equal(h.set_aside_share_pct, 75, "x, and then q (one complaint, no failure) or y");
    // x and y set aside (a tie goes to the one with a failure: the stricter reading); z and q left
    assert.deepEqual(h.rest, { addresses: 2, trouble_addresses: 1, failing_addresses: 0, trouble_share_pct: 50 }, "q only complained");
    assert.equal(h.p50_ms, 1000);
    assert.equal(h.usd_per_run, 0.00125);
    assert.deepEqual(h.routes.map((x) => [x.route, x.runs, x.trouble, x.refused]), [["POST /api/quiz/answer", 3, 2, 0], ["POST /api/register", 1, 0, 1]]);
    // complaints count only in the windows given
    assert.equal(health(db, r, 0, 200_000, [[0, 100_010]]).trouble, 2);
  });

  it("compares the live release since its deploy with what the one before answered in the week before", () => {
    const db = freshDb();
    const { v1, v2, deployed } = twoReleases(db);
    run(db, { release: v1, at: deployed - BASELINE_MS - 1000, state: "failed", addr: "old" }); // too old to count
    trouble(db, v2, 4);
    const c = comparison(db, T0)!;
    assert.equal(c.live.release, v2);
    assert.deepEqual([c.before.runs, c.before.trouble], [40, 0]);
    assert.deepEqual([c.now.runs, c.now.failed, c.now.trouble_addresses], [22, 12, 4]);
  });
});

describe("when the ops agent may roll back", () => {
  it("a fresh deploy that is worse for visitors from several addresses: back to the release before it", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    trouble(db, v2, MIN_ADDRESSES);
    assert.equal(MIN_ADDRESSES, 4);
    assert.deepEqual(rollbackCheck(db, T0), { ok: true, from: v2, to: v1 });
    const r = rollBack(db, { by: "ops:job1", reason: "failed runs from many addresses since the deploy" }, T0);
    assert.deepEqual(r, { ok: true, from: v2, to: v1, schema: [] });
    const live = liveRelease(db)!;
    assert.deepEqual([live.release, live.how, live.by, live.prev, live.reason], [v1, "rollback", "ops:job1", v2, "failed runs from many addresses since the deploy"]);
    const ev = db.prepare("SELECT data FROM events WHERE kind = 'release.rollback'").get() as { data: string };
    assert.equal(JSON.parse(ev.data).to, v1);
  });

  it("never on a visitor or two's trouble, even with some bad luck elsewhere: that is someone trying to get the old release back", () => {
    const db = freshDb();
    const { v2 } = twoReleases(db);
    trouble(db, v2, 2, 50); // lots of failures, from two addresses
    run(db, { release: v2, at: T0 - 20 * 60_000, state: "failed", addr: "unlucky" }); // and one ordinary visitor's timeout
    const c = rollbackCheck(db, T0);
    assert.equal(c.ok, false);
    assert.match((c as { why: string }).why, /set aside the 2 addresses with the most trouble, and only 1 other address had a failed run or a 5xx answer\. A rollback needs 2 or more/);
    assert.equal(rollBack(db, { by: "ops:job1", reason: "lots of failures since the deploy" }, T0).ok, false);
    assert.equal(liveRelease(db)!.release, v2, "still live");
    // three addresses at it, and nobody else in trouble
    const db2 = freshDb();
    const t = twoReleases(db2);
    trouble(db2, t.v2, 3, 50);
    assert.match((rollbackCheck(db2, T0) as { why: string }).why, /only 1 other address had a failed run/);
    // three, and an unlucky visitor, on a busy site: not a bigger share than before
    run(db2, { release: t.v2, at: T0 - 20 * 60_000, state: "failed", addr: "unlucky" });
    for (let i = 0; i < 60; i++) run(db2, { release: t.v2, at: T0 - 15 * 60_000 + i, addr: `busy${i}` });
    assert.match((rollbackCheck(db2, T0) as { why: string }).why, /2\.8% of the others had trouble on this release, against 0% .*isn't clearly worse/);
  });

  it("never on complaints alone: they cost nothing to file", () => {
    const db = freshDb();
    const { v2 } = twoReleases(db);
    for (let i = 0; i < 10; i++) run(db, { release: v2, at: T0 - 30 * 60_000 + i, addr: `ok${i}` });
    for (let i = 0; i < 8; i++) complaint(db, { at: T0 - 20 * 60_000 + i, addr: `c${i}`, category: i % 2 ? "bug" : "dispute" });
    const c = rollbackCheck(db, T0);
    assert.match((c as { why: string }).why, /no other address had a failed run or a 5xx answer \(6 only complained\)\. .*complaints alone never do/);
    // with failures spread over enough visitors, complaints count too
    for (let i = 0; i < 4; i++) run(db, { release: v2, at: T0 - 10 * 60_000 + i, state: "failed", addr: `c${i}` });
    assert.equal(rollbackCheck(db, T0).ok, true);
  });

  it("never when the new release has had no trouble, or isn't clearly worse than the one before, or that answered too little to know", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    for (let i = 0; i < 10; i++) run(db, { release: v2, at: T0 - 10 * 60_000 + i, addr: `ok${i}` });
    assert.match((rollbackCheck(db, T0) as { why: string }).why, /no trouble/);
    trouble(db, v2, 6, 1); // 6 addresses with one failure each: 4 of the 14 others
    for (let i = 0; i < 8; i++) run(db, { release: v1, at: T0 - 20 * HOUR_MS + i, state: "failed", addr: `a${i}` }); // every address v1 served had trouble too
    assert.match((rollbackCheck(db, T0) as { why: string }).why, /28\.6% of the others had trouble on this release, against 100% on release .*isn't clearly worse/);

    const db2 = freshDb();
    const a = release(site());
    const b = release(site({ extra: "b" }));
    noteDisk(db2, a, T0 - 2 * HOUR_MS);
    for (let i = 0; i < 3; i++) run(db2, { release: a.id, at: T0 - 2 * HOUR_MS + 1000 + i, addr: `a${i}` });
    noteDisk(db2, b, T0 - HOUR_MS);
    trouble(db2, b.id, 4);
    assert.match((rollbackCheck(db2, T0) as { why: string }).why, /answered only 3 requests/);
  });

  it("never to a release that ran on another schema than the one applied now: migrations only go forward", () => {
    const db = freshDb();
    const { v2 } = twoReleases(db, { v2Migrations: ["001_quiz", "002_more"] });
    trouble(db, v2, 5);
    assert.match((rollbackCheck(db, T0) as { why: string }).why, /ran on another schema than the one applied now \(\+002_more\)/);
    // a migration added later, with the release's own files unchanged, counts the same
    const db2 = freshDb();
    const t = twoReleases(db2);
    trouble(db2, t.v2, 5);
    assert.equal(rollbackCheck(db2, T0).ok, true);
    noteDisk(db2, release(site({ extra: "A change of instructions.", migrations: ["001_quiz", "002_later"] })), T0 - 10 * 60_000);
    assert.equal(liveRelease(db2)!.release, t.v2, "the same release, not a deploy");
    assert.match((rollbackCheck(db2, T0) as { why: string }).why, /another schema .*\+002_later/);
  });

  it("never forward: after the owner reverts to an older release, the one they left is not the way back", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    noteDisk(db, release(site()), T0 - 30 * 60_000); // the owner redeploys v1's files
    assert.deepEqual([liveRelease(db)!.release, liveRelease(db)!.prev], [v1, v2]);
    for (let a = 0; a < 6; a++) run(db, { release: v1, at: T0 - 10 * 60_000 + a, state: "failed", addr: `t${a}` });
    assert.match((rollbackCheck(db, T0) as { why: string }).why, /newer than this one: the owner went back to this release on purpose/);
    // nor does a bare `ia rollback` go there: the operator names it if that is what they want
    assert.match((rollBack(db, { by: "operator", reason: "x" }, T0) as { why: string }).why, /newer than .*name the one you want/);
    assert.equal((rollBack(db, { by: "operator", reason: "x", to: v2 }, T0) as { to: string }).to, v2);
  });

  it("never to a release that doesn't load any more, and nothing is recorded", () => {
    const db = freshDb();
    const data = tmp("rel-data-");
    const { v1, v2 } = twoReleases(db);
    trouble(db, v2, 5);
    const files = JSON.parse((db.prepare("SELECT files FROM releases WHERE id = ?").get(v1) as { files: string }).files);
    db.prepare("UPDATE releases SET files = ? WHERE id = ?").run(JSON.stringify({ ...files, "models.json": "{ not json" }), v1);
    const r = rollBack(db, { by: "ops:j", reason: "lots of trouble since the deploy", dirs: { siteDir: SITE, dataDir: data } }, T0);
    assert.equal(r.ok, false);
    assert.match((r as { why: string }).why, new RegExp(`release ${v1} doesn't load any more`));
    assert.equal(liveRelease(db)!.release, v2);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM release_log WHERE how = 'rollback'").get() as { n: number }).n, 0);
  });

  it("only within a day of the deploy, only once, and never a release the owner put live", () => {
    const db = freshDb();
    const { v2, deployed } = twoReleases(db);
    trouble(db, v2, 5);
    assert.match((rollbackCheck(db, deployed + ROLLBACK_WINDOW_MS + 1000) as { why: string }).why, /live for 24 hours; after 24 a rollback is the owner's call/);
    assert.equal(rollBack(db, { by: "ops:a", reason: "plenty of trouble since the deploy" }, T0).ok, true);
    // the release it went back to is itself a rollback: going back further is the owner's call
    const again = rollBack(db, { by: "ops:b", reason: "plenty of trouble since the deploy" }, T0 + 1000);
    assert.equal(again.ok, false);
    assert.match((again as { why: string }).why, /already a rollback \(the ops agent\)/);
    // the owner puts the new one back: the ops agent can't take it down again
    assert.equal(rollForward(db, { by: "operator", reason: "it was an attack" }, T0 + 2000).ok, true);
    assert.equal(liveRelease(db)!.release, v2);
    trouble(db, v2, 5);
    assert.match((rollbackCheck(db, T0 + 3000) as { why: string }).why, /owner put this release live by hand/);
  });

  it("the first release has nothing to go back to", () => {
    const db = freshDb();
    noteDisk(db, release(site()), T0);
    assert.match((rollbackCheck(db, T0) as { why: string }).why, /no earlier release/);
    assert.match((rollbackCheck(freshDb(), T0) as { why: string }).why, /no release has been recorded/);
  });
});

describe("the operator", () => {
  it("rolls back to the release before, walking back the deploys, or to any stored one by id, prefix or label", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    const v3 = release(site({ extra: "v3" }));
    noteDisk(db, v3, T0);
    assert.deepEqual(rollBack(db, { by: "operator", reason: "x" }, T0 + 1), { ok: true, from: v3.id, to: v2, schema: [] });
    assert.deepEqual(rollBack(db, { by: "operator", reason: "x" }, T0 + 2), { ok: true, from: v2, to: v1, schema: [] }, "walks back, never forward");
    assert.match((rollBack(db, { by: "operator", reason: "x" }, T0 + 3) as { why: string }).why, /no release before/);
    assert.equal((rollBack(db, { by: "operator", reason: "x", to: v3.id.slice(0, 6) }, T0 + 4) as { to: string }).to, v3.id);
    assert.match((rollBack(db, { by: "operator", reason: "x", to: v3.id }, T0 + 5) as { why: string }).why, /already live/);
    db.prepare("UPDATE releases SET label = 'abc1234' WHERE id = ?").run(v1);
    assert.equal((rollBack(db, { by: "operator", reason: "x", to: "abc1234" }, T0 + 6) as { to: string }).to, v1);
    assert.match((rollBack(db, { by: "operator", reason: "x", to: "ffffffff" }, T0 + 7) as { why: string }).why, /no stored release/);
  });

  it("finds a release by its id, the start of one or its label, and nothing else", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    db.prepare("UPDATE releases SET label = 'v1-commit' WHERE id = ?").run(v1);
    assert.deepEqual(findRelease(db, v1), { id: v1 });
    assert.deepEqual(findRelease(db, v2.slice(0, 5)), { id: v2 });
    assert.deepEqual(findRelease(db, "v1-commit"), { id: v1 });
    for (const bad of ["nope", "e", "", "added", "%", "_"]) assert.ok("error" in findRelease(db, bad), bad);
  });

  it("takes addresses, long ids and email addresses out of a reason before it is shown anywhere", () => {
    const out = scrub("rolled back: 203.0.113.9 and 2001:db8::1 and fe80:0:0:0:1:2:3:4 crashed it, job 94724cc95e4b8a403ea2114644956f61, ask a@b.example at 12:30:45 about ad36324717e2");
    assert.equal(out, "rolled back: [address] and [address] and [address] crashed it, job [id], ask [email] at 12:30:45 about ad36324717e2");
    const db = freshDb();
    twoReleases(db);
    rollBack(db, { by: "operator", reason: "blame 198.51.100.7" }, T0);
    assert.equal(liveRelease(db)!.reason, "blame [address]");
  });

  it("may go back across a schema change, and is told", () => {
    const db = freshDb();
    const { v1 } = twoReleases(db, { v2Migrations: ["001_quiz", "002_more"] });
    const r = rollBack(db, { by: "operator", reason: "x" }, T0);
    assert.deepEqual(r, { ok: true, from: liveRelease(db)!.prev, to: v1, schema: ["+002_more"] });
  });

  it("rolls forward to the release on disk; nothing to do when it is live", () => {
    const db = freshDb();
    const { v2 } = twoReleases(db);
    assert.match((rollForward(db, { by: "operator", reason: "x" }, T0) as { why: string }).why, /already live/);
    rollBack(db, { by: "operator", reason: "x" }, T0 + 1);
    assert.deepEqual(rollForward(db, { by: "operator", reason: "x" }, T0 + 2), { ok: true, from: liveRelease(db)!.prev, to: v2, schema: [] });
    assert.equal(liveRelease(db)!.how, "rollforward");
  });
});

describe("what the ops agent and /info are told", () => {
  it("the ops agent: the live release, and while it is a fresh deploy the comparison and whether a rollback would go through; never who", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    trouble(db, v2, 4);
    const o = releasesForOps(db, T0)!;
    assert.deepEqual([o.live.id, o.live.how, o.live.age_min, o.previous?.id], [v2, "deploy", 60, v1]);
    assert.equal(o.since_deploy!.trouble_addresses, 4);
    assert.equal(o.previous_release_when_live!.runs, 40);
    assert.deepEqual(o.rollback, { possible: true, to: v1 });
    const text = JSON.stringify(o);
    for (const who of ["v-t0", "v-ok1", "\"t0\"", "198.51.100"]) assert.ok(!text.includes(who), `no ${who}`);
    // a day later: just the live release, and why not
    const later = releasesForOps(db, T0 + 2 * ROLLBACK_WINDOW_MS)!;
    assert.equal(later.since_deploy, undefined);
    assert.equal(later.rollback.possible, false);
  });

  it("/info: which release is live, how each did, and every change with its reason; never who", () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    trouble(db, v2, 4);
    rollBack(db, { by: "ops:job9", reason: "12 failed runs across 4 addresses since the deploy" }, T0);
    const s = releasesSummary(db, T0 + 1000);
    assert.deepEqual([s.live!.id, s.live!.how, s.live!.by], [v1, "rollback", "the ops agent"]);
    assert.deepEqual([s.deploys_7d, s.rollbacks_7d], [2, 1]);
    assert.deepEqual(s.releases.map((r) => [r.id, r.live, r.runs]), [[v1, true, 40], [v2, false, 22]]);
    assert.equal(s.releases[1].trouble_pct, 54.5);
    assert.deepEqual(s.changes.map((c) => [c.how, c.by, c.release, c.prev_live_min]), [["rollback", "the ops agent", v1, 60], ["deploy", "a deploy", v2, null], ["deploy", "a deploy", v1, null]]);
    assert.equal(s.changes[0].reason, "12 failed runs across 4 addresses since the deploy");
    assert.deepEqual(s.rules, { window_h: 24, set_aside: 2, min_failing: 2, min_addresses: 4, margin_pts: 10, min_baseline_runs: 5, complaints: ["bug", "dispute", "slow"] });
    const text = JSON.stringify(s);
    for (const who of ["v-t0", "\"t1\"", "ops:job9", "job9"]) assert.ok(!text.includes(who), `no ${who}`);
  });
});

describe("the rollback_release tool", () => {
  const ctx = (db: DB, kind: "http" | "ops"): ToolContext => ({
    db,
    cfg: { ...config, supportWebhookUrl: "" },
    app,
    job: { id: "f".repeat(32), kind, client: kind === "ops" ? "ops" : "c".repeat(32), route: kind === "ops" ? "ops" : "* /api/*" } as JobRow,
    tx: null as never,
    knobDefaults: knobDefaults(config),
  });
  const tool = toolsFor("ops", config, app).find((t) => t.name === "rollback_release")!;

  it("belongs to the ops agent only", () => {
    assert.ok(tool);
    assert.ok(!toolsFor("http", config, app).some((t) => t.name === "rollback_release"), "the request agent can't roll back");
  });

  it("rolls back when the platform allows it, and the owner gets an escalation; refuses with the reason otherwise", async () => {
    const db = freshDb();
    const { v1, v2 } = twoReleases(db);
    const no = await runTool(tool, { reason: "lots of trouble since the deploy, honestly" }, ctx(db, "ops"));
    assert.equal(no.isError, true);
    assert.match(no.text, /can't roll back: this release has had no trouble/);
    // the trouble is recent (relative to now) so the tool's own clock sees it
    const now = Date.now();
    db.prepare("UPDATE release_log SET at = ? WHERE release = ?").run(now - HOUR_MS, v2);
    for (let a = 0; a < 4; a++) for (let i = 0; i < 3; i++) run(db, { release: v2, at: now - 10 * 60_000 + a * 1000 + i, state: "failed", addr: `t${a}` });
    db.prepare("UPDATE jobs SET finished_at = finished_at - ? WHERE release = ?").run(T0 - now + 3 * HOUR_MS, v1);
    const asked = await runTool(tool, { reason: "12 of 12 runs failed across 4 addresses since the deploy; v1 had none" }, ctx(db, "http"));
    assert.match(asked.text, /only the ops agent/);
    const ok = await runTool(tool, { reason: "12 of 12 runs failed across 4 addresses since the deploy; v1 had none" }, ctx(db, "ops"));
    assert.equal(ok.isError, false, ok.text);
    assert.deepEqual(JSON.parse(ok.text).to, v1);
    const esc = db.prepare("SELECT severity, subject, body FROM escalations").get() as { severity: string; subject: string; body: string };
    assert.equal(esc.severity, "high");
    assert.match(esc.subject, new RegExp(`${v2} -> ${v1}`));
    assert.match(esc.body, /ia rollforward/);
    assert.equal(liveRelease(db)!.by, `ops:${"f".repeat(32)}`);
    const nope = await runTool(tool, { reason: "and once more for good measure please" }, ctx(db, "ops"));
    assert.match(nope.text, /already a rollback/);
  });
});

describe("prompts and the mock ops agent", () => {
  it("the ops prompt explains releases and the downgrade attack, and stays byte-stable; the check carries <releases>", () => {
    const p = opsSystemPrompt(app);
    assert.equal(p, opsSystemPrompt(app));
    assert.match(p, /rollback_release/);
    assert.match(p, /Never roll back on what one address does/);
    assert.match(p, /unless at least 2 of those other addresses had failed runs or 5xx answers \(complaints alone never do\)/);
    const m = opsUserMessage({}, {}, "now", undefined, undefined, undefined, { live: { id: "abc" } });
    assert.match(m, /<releases source="platform">\n\{"live":\{"id":"abc"\}\}\n<\/releases>/);
  });

  it("the mock ops agent rolls back when the platform would let it and the trouble is spread out, and not otherwise", async () => {
    const calls: string[] = [];
    const call = async (name: string) => (calls.push(name), { ok: true, from: "b", to: "a" });
    const msg = (o: object) => opsUserMessage({}, {}, "now", undefined, undefined, undefined, o);
    const base = { live: { id: "b" }, previous: { id: "a" }, previous_release_when_live: { trouble_pct: 1 } };
    const out = (await quiz({ profile: { kind: "ops" } as never, message: msg({ ...base, since_deploy: { runs: 30, trouble_pct: 60, trouble_addresses: 9, top_address_share_pct: 15 }, rollback: { possible: true } }), call: call as never })) as { healthy: boolean; actions: string[] };
    assert.deepEqual([out.healthy, calls], [false, ["rollback_release"]]);
    calls.length = 0;
    await quiz({ profile: { kind: "ops" } as never, message: msg({ ...base, since_deploy: { runs: 30, trouble_pct: 60, trouble_addresses: 3, top_address_share_pct: 80 }, rollback: { possible: true } }), call: call as never });
    await quiz({ profile: { kind: "ops" } as never, message: msg({ ...base, since_deploy: { runs: 30, trouble_pct: 60, trouble_addresses: 9, top_address_share_pct: 15 }, rollback: { possible: false } }), call: call as never });
    await quiz({ profile: { kind: "ops" } as never, message: msg({ live: { id: "b" }, rollback: { possible: false } }), call: call as never });
    assert.deepEqual(calls, [], "concentrated trouble, a refusal, or no comparison: no rollback");
  });
});
