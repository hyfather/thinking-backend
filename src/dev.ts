import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { createGateway } from "./gateway.ts";
import { AppStore } from "./store.ts";
import { log } from "./log.ts";
import { makeEngine, openTraffic, Worker } from "./worker.ts";

// Local development: gateway + worker in one process, static files served by
// the gateway (no nginx). `IA_ENGINE=mock npm run dev` needs no API key.
const db = openDb(config.dataDir);
const store = await AppStore.open(config.dataDir, config.siteDir, db);
const worker = new Worker(db, store, config, makeEngine(config));
worker.traffic = await openTraffic(config);
worker.start();
const gw = createGateway({ db, store, cfg: config, serveStatic: true });
gw.server.listen(config.port, config.host, () =>
  log.info("dev.ready", { url: `http://${config.host}:${config.port}/`, engine: config.engine }),
);
// Re-read site/ as a deploy would (a new release, when anything in it changed: src/releases.ts).
process.on("SIGHUP", () => {
  void Promise.all([gw.reload(), worker.reload()]).catch((e) => log.error("reload.failed", { error: (e as Error).message }));
});
process.on("SIGINT", async () => {
  await gw.close();
  await worker.stop(5_000);
  process.exit(0);
});
