import { VercelBans } from "./bans_vercel.ts";
import { type Config, config } from "./config.ts";
import { openDb } from "./db.ts";
import { createGateway } from "./gateway.ts";
import { log } from "./log.ts";
import { restoreSnapshot, Snapshotter } from "./snapshot.ts";
import { AppStore } from "./store.ts";
import { makeEngine, openTraffic, Worker } from "./worker.ts";

// Gateway and worker in one process, for a deployment without nginx and systemd:
// one container behind a CDN (Vercel in front of Modal, see deploy/README.md).
// On EC2 the two run as separate services (src/gateway.ts, src/worker.ts) and
// this file is not used; src/dev.ts is the same idea for a laptop.
//
// What it adds over dev.ts: the settings a hosted origin must have are checked
// before anything listens, the databases are restored from and copied to a
// durable directory (src/snapshot.ts), IP bans go to the Vercel Firewall
// (src/bans_vercel.ts), and SIGTERM drains running agent jobs before exiting.

const hosted = config.edgeProvider !== "nginx";
const cfg: Config = {
  ...config,
  // No nginx: nothing sends access-log lines or answers stub_status.
  obsUdpPort: hosted ? 0 : config.obsUdpPort,
  nginxStatusUrl: hosted ? "" : config.nginxStatusUrl,
};

const problems: string[] = [];
if (cfg.edgeProvider === "vercel") {
  // Without the secret anyone could call the origin directly, claim to be 127.0.0.1
  // in X-Real-IP (which the gateway trusts from its proxy) and open the dashboard.
  if (cfg.originSecret.length < 24) problems.push("IA_ORIGIN_SECRET: required with IA_EDGE_PROVIDER=vercel, at least 24 characters (openssl rand -hex 32)");
  if (cfg.clientSalt === "dev-salt") problems.push("IA_CLIENT_SALT: set a random value (openssl rand -hex 16)");
  if (!cfg.vercelToken || !cfg.vercelProjectId) log.warn("serve.vercel_api_off", { effect: "no coherent edge cache (short TTLs only) and IP bans are not enforced", need: "VERCEL_TOKEN, VERCEL_PROJECT_ID" });
}
if (problems.length) {
  for (const p of problems) log.error("serve.config", { problem: p });
  process.exit(78);
}

if (cfg.snapshotDir) restoreSnapshot(cfg.snapshotDir, cfg.dataDir);
const db = openDb(cfg.dataDir);
const store = await AppStore.open(cfg.dataDir, cfg.siteDir, db);
const worker = new Worker(db, store, cfg, makeEngine(cfg));
worker.traffic = await openTraffic(cfg);
worker.start();
const gw = createGateway({ db, store, cfg, serveStatic: cfg.serveStatic });
const bans = cfg.edgeProvider === "vercel" ? new VercelBans(db, cfg) : null;
bans?.start();
const snaps = cfg.snapshotDir ? new Snapshotter(cfg.dataDir, cfg.snapshotDir) : null;
snaps?.start(cfg.snapshotS);

gw.server.listen(cfg.port, cfg.host, () =>
  log.info("serve.ready", { host: cfg.host, port: cfg.port, engine: cfg.engine, edge: cfg.edgeProvider, snapshots: cfg.snapshotDir || null, worker: worker.id }),
);

process.on("SIGHUP", () => {
  // Re-read site/APP.md, app.json, models.json and bff.js; keep the old ones if they don't validate.
  void Promise.all([gw.reload(), worker.reload()]).catch((e) => log.error("reload.failed", { error: (e as Error).message }));
});

let stopping = false;
const shutdown = async (sig: string) => {
  if (stopping) return;
  stopping = true;
  log.info("serve.stopping", { sig, in_flight: worker.inFlight });
  // The worker first: answers of jobs that finish in the grace period still reach
  // their waiting requests through the gateway. Then the listener.
  await worker.stop(Number(process.env.IA_STOP_GRACE_MS ?? 60_000));
  gw.server.closeIdleConnections();
  await Promise.race([gw.close(), new Promise((r) => setTimeout(r, 3_000))]);
  bans?.stop();
  snaps?.stop();
  // Everything that writes is stopped (the worker closed traffic.duckdb): take the last, complete copy.
  if (snaps) await snaps.run(true).catch((e) => log.error("snapshot.failed", { error: (e as Error).message }));
  db.close();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
