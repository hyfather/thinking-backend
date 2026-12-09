"""thinking-backend on Modal: the gateway and the agent pool in one container.

Deployed by deploy/hosted.sh (which also puts Vercel in front of it); by hand:

    modal deploy deploy/modal/app.py

One container, always on, never more than one:
  - the job queue and the app's data are SQLite files, so every request has to
    reach the same process (max_containers=1);
  - the worker keeps Claude Code processes started and waiting; a container that
    scales to zero would throw them away and the next visitor would wait for a
    cold start (min_containers=1).

The container's disk is gone when it is replaced, so the databases are copied to
a Modal Volume every IA_SNAPSHOT_S seconds and at shutdown, and restored from it
at start (src/snapshot.ts explains why they don't live on the Volume itself).

Settings and credentials come from the Modal Secret "thinking-backend"
(deploy/hosted.env.example lists them).
"""

import subprocess
from pathlib import Path

import modal

# Modal imports this file again inside the container, as /root/app.py, where there is
# no repository above it. The paths below are only read on the machine that deploys.
_HERE = Path(__file__).resolve()
REPO = _HERE.parents[2] if len(_HERE.parents) > 2 else _HERE.parent
PORT = 8080
SNAPSHOTS = "/snapshots"

app = modal.App("thinking-backend")

image = (
    modal.Image.from_registry("node:24-bookworm-slim", add_python="3.12")
    .entrypoint([])
    # Dependencies first, in their own layer: it is rebuilt only when the lockfile changes.
    .add_local_file(REPO / "package.json", "/app/package.json", copy=True)
    .add_local_file(REPO / "package-lock.json", "/app/package-lock.json", copy=True)
    .run_commands("cd /app && npm ci --omit=dev --no-audit --no-fund --loglevel=error")
    .env(
        {
            "NODE_ENV": "production",
            "IA_HOST": "0.0.0.0",
            "IA_PORT": str(PORT),
            "IA_SITE_DIR": "/app/site",
            "IA_DATA_DIR": "/var/lib/thinking-backend",  # the container's own disk
            "IA_SNAPSHOT_DIR": SNAPSHOTS,  # the Volume
            "IA_EDGE_PROVIDER": "vercel",
            "IA_LOOP_HOST": "modal",  # where the loop runs, for the benchmark on /info
            # Modal gives a container about 30 s to exit: 15 s for running agent jobs
            # (the rest are re-queued), the remainder for the final snapshot.
            "IA_STOP_GRACE_MS": "15000",
        }
    )
    # The code itself is added when the container starts, so a deploy doesn't rebuild the image.
    .add_local_dir(REPO / "src", "/app/src")
    .add_local_dir(REPO / "site", "/app/site", ignore=["**/*.gz"])
)

snapshots = modal.Volume.from_name("thinking-backend-data", version=2, create_if_missing=True)


@app.server(
    image=image,
    secrets=[modal.Secret.from_name("thinking-backend")],
    volumes={SNAPSHOTS: snapshots},
    port=PORT,
    unauthenticated=True,  # public URL; the gateway itself only answers Vercel (IA_ORIGIN_SECRET)
    # Sized for 32 agents at once (IA_CONCURRENCY in deploy/hosted.env.example): about 400 MB
    # for each one running, about 200 MB for each warm spare (IA_SPARES), 0.5 GB for the
    # gateway and the worker. Billed on what is requested while the container is up.
    cpu=4.0,
    memory=24576,  # MiB
    min_containers=1,
    max_containers=1,
    startup_timeout=120,
    exit_grace_period=30,
)
class Backend:
    @modal.enter()
    def start(self):
        self.proc = subprocess.Popen(
            ["node", "--disable-warning=ExperimentalWarning", "src/serve.ts"],
            cwd="/app",
        )

    @modal.exit()
    def stop(self):
        # SIGTERM: src/serve.ts drains the worker and writes the last snapshot.
        self.proc.terminate()
        try:
            self.proc.wait(timeout=25)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        snapshots.commit()
