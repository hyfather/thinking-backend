import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { log } from "./log.ts";

// Durable copies of the data directory (hosted deployments).
//
// Everything here stores its state in SQLite files in WAL mode, which needs a
// real local disk (shared memory, file locks). A network volume such as a Modal
// Volume gives neither, and is itself copied in the background, which would
// catch a database mid-write. So the databases stay on the container's own
// disk, and this module copies them to the volume:
//
//   - every IA_SNAPSHOT_S seconds and on shutdown, each *.sqlite is copied with
//     SQLite's online backup (a consistent image, taken while it is in use) to
//     a temporary name and renamed into place, so the volume only ever holds
//     complete files;
//   - at start-up, if the data directory has no databases yet (a new
//     container), they are restored from the volume.
//
// What this costs: a container that dies without a clean shutdown loses the
// writes since the last snapshot (up to IA_SNAPSHOT_S seconds). traffic.duckdb
// (the page-view log) is only copied at shutdown, after it is closed: a file
// DuckDB has open can't be copied safely.

const SQLITE = /^[\w.-]+\.sqlite$/;
const AT_REST = /^[\w.-]+\.duckdb$/;

export function restoreSnapshot(snapshotDir: string, dataDir: string): string[] {
  mkdirSync(dataDir, { recursive: true });
  if (!existsSync(snapshotDir)) return [];
  if (readdirSync(dataDir).some((f) => SQLITE.test(f))) return []; // this disk already has data: it is newer
  const restored: string[] = [];
  for (const f of readdirSync(snapshotDir)) {
    if (!SQLITE.test(f) && !AT_REST.test(f)) continue;
    copyFileSync(path.join(snapshotDir, f), path.join(dataDir, f));
    restored.push(f);
  }
  if (restored.length) log.info("snapshot.restored", { from: snapshotDir, files: restored });
  return restored;
}

export class Snapshotter {
  private dataDir: string;
  private dir: string;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  lastAt: number | null = null;

  constructor(dataDir: string, snapshotDir: string) {
    this.dataDir = dataDir;
    this.dir = snapshotDir;
    mkdirSync(snapshotDir, { recursive: true });
  }

  start(everyS: number): void {
    if (everyS <= 0) return;
    this.timer = setInterval(() => void this.run(), everyS * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // One snapshot at a time; a second caller waits for the one in progress and then takes its own.
  run(atRest = false): Promise<void> {
    if (this.running) return this.running.then(() => this.run(atRest));
    this.running = this.once(atRest).finally(() => (this.running = null));
    return this.running;
  }

  private async once(atRest: boolean): Promise<void> {
    const t0 = Date.now();
    const done: string[] = [];
    for (const f of readdirSync(this.dataDir)) {
      const src = path.join(this.dataDir, f);
      const tmp = path.join(this.dir, `.${f}.tmp`);
      try {
        if (SQLITE.test(f)) {
          const db = new DatabaseSync(src, { readOnly: true });
          try {
            await backup(db, tmp);
          } finally {
            db.close();
          }
        } else if (atRest && AT_REST.test(f) && statSync(src).isFile()) {
          copyFileSync(src, tmp);
        } else continue;
        renameSync(tmp, path.join(this.dir, f));
        done.push(f);
      } catch (e) {
        rmSync(tmp, { force: true });
        log.error("snapshot.failed", { file: f, error: (e as Error).message });
      }
    }
    this.lastAt = Date.now();
    log.debug("snapshot.done", { files: done, ms: Date.now() - t0, at_rest: atRest });
  }
}
