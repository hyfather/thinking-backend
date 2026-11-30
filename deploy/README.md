# deploy/

What puts thinking-backend on a machine. `setup.sh` does all of it; this file says what each
piece is, so you can also apply one by hand.

| File | Installed as | What it is |
|---|---|---|
| `setup.sh` | (run from a checkout) | Installs packages, copies the checkout to `/opt/intelligent-app`, renders and installs everything below, starts the services. Safe to re-run. |
| `nginx/intelligent-app.conf` | `/etc/nginx/conf.d/intelligent-app.conf` | The nginx site: static files, rate limits, the cache, the proxy to the gateway, the ban map. A template: `__SITE_DIR__` and `__APP_DIR__` are replaced at install. |
| `nginx/ia_edge.js` | loaded from `/opt/intelligent-app/deploy/nginx/` | njs code for the state-coherent edge cache. |
| `nginx/without-njs.sh` | (run on the rendered config) | Rewrites the site config for an nginx without the njs module: plain TTL caching. |
| `systemd/ia-gateway.service`, `ia-worker.service` | `/etc/systemd/system/` | The two services, run as user `ia`, sandboxed, reading `/etc/intelligent-app/env`. |
| `systemd/ia-bans.path`, `ia-bans.service` | `/etc/systemd/system/` | Runs the ban helper as root whenever the worker's ban list changes. |
| `ia-nginx-bans` | `/usr/local/sbin/ia-nginx-bans` | Turns the ban list into `/etc/nginx/ia-bans.conf`, checks it with `nginx -t`, reloads nginx. |
| `env.example` | `/etc/intelligent-app/env` (first install only) | Settings and credentials. `setup.sh` fills in the paths and generates the salt and admin token. |

## nginx by hand

```bash
conf=/tmp/intelligent-app.conf
sed -e "s#__SITE_DIR__#/opt/intelligent-app/site#g" -e "s#__APP_DIR__#/opt/intelligent-app#g" \
  deploy/nginx/intelligent-app.conf > "$conf"
# only if nginx has no njs module (nginx-mod-njs / libnginx-mod-http-js):
deploy/nginx/without-njs.sh "$conf"
diff /etc/nginx/conf.d/intelligent-app.conf "$conf"      # see what will change
sudo install -m 644 "$conf" /etc/nginx/conf.d/intelligent-app.conf
sudo test -f /etc/nginx/ia-bans.conf || echo "# no banned addresses yet" | sudo tee /etc/nginx/ia-bans.conf
sudo nginx -t && sudo systemctl reload nginx
```

`setup.sh` also edits the distribution's `/etc/nginx/nginx.conf`: it removes the default
server on port 80, raises `worker_connections` to 8192 and sets `worker_rlimit_nofile`.
`worker_processes auto` (one nginx worker per core) is the distribution default and is left alone.

## Static files

nginx serves `site/public` with `gzip_static`, so every `.js`, `.css`, `.html`, `.svg` and
`.json` there needs a `.gz` beside it. `setup.sh` writes them; after editing a file by hand:

```bash
gzip -9 -k -f -n /opt/intelligent-app/site/public/<file>
```

## After a change

| Changed | Apply with |
|---|---|
| `site/APP.md`, `bff.js`, `app.json`, `models.json`, a new migration | `sudo systemctl reload ia-worker ia-gateway` |
| anything under `src/` | `sudo systemctl restart ia-worker ia-gateway` |
| `site/public/` | nothing (nginx serves the files), but refresh the `.gz` copies |
| `deploy/nginx/` | render and install as above |
| `/etc/intelligent-app/env` | `sudo systemctl restart ia-worker ia-gateway` |

Or re-run `sudo deploy/setup.sh` from the checkout, which does all of it.

## Hosted: Vercel in front of Modal

A second way to run the same code, for when you don't want a machine. EC2 stays the
preferred one. `deploy/hosted.sh` does all of it; it has **not been run against real Vercel
and Modal accounts yet** (see "What has been tested").

| File | What it is |
|---|---|
| `hosted.sh` | Creates the Modal Secret, deploys the backend to Modal, sets the backend's URL and the origin secret on the Vercel project, deploys `site/public` and the routes to Vercel. Safe to re-run. |
| `hosted.env.example` | Settings and credentials. Copy to `deploy/.env.hosted` (ignored by git). |
| `modal/app.py` | One always-on container running `src/serve.ts`: gateway and worker in one process, databases on local disk, copied to a Modal Volume. |
| `vercel/vercel.json` | The static site plus routes that pass `/api/` and the public parts of `/_ia/` to the backend, adding the origin secret. |

Who does what nginx does on EC2:

| nginx on EC2 | Hosted |
|---|---|
| Serves `site/public` | Vercel |
| Cache that is exact after every write (njs, epochs in the key) | Vercel's CDN. The backend tags each shareable answer with the tables it read and deletes those tags through Vercel's API before a write is answered (`src/edge_vercel.ts`). |
| IP bans (`ia-nginx-bans`) | Vercel Firewall IP rules, kept equal to the active bans through Vercel's API (`src/bans_vercel.ts`). `ban_ip`, `ia ban` and the limits are unchanged. |
| Rate limits per IP | **Not set up by the script.** Add rate-limit rules in the Vercel Firewall (EC2 uses 20 requests/s on `/api/`, and 30 writes/minute). Until then only the queue limits apply (`IA_MAX_QUEUE`, `IA_MAX_QUEUED_PER_CLIENT`). |
| Only nginx can reach the gateway (loopback) | The backend's Modal URL is public, so it answers only requests carrying `IA_ORIGIN_SECRET`, which Vercel adds. `src/serve.ts` refuses to start without it. |
| Per-request log for the dashboard | The dashboard counts what reaches the backend. Requests Vercel answers from its cache or as static files are not in it. |

API access the backend needs:

- **Vercel**: `VERCEL_TOKEN` and `VERCEL_PROJECT_ID` (and `VERCEL_ORG_ID` for a team). Used for exactly
  three calls: delete cache by tag, read the firewall's IP rules, add or remove one. Without
  the token the site still works, with answers cached for a second or two and bans not enforced.
  The token stays in the gateway process; agents run with a filtered environment and never see it.
- **Modal**: none at run time. `hosted.sh` uses your logged-in `modal` CLI to deploy; nothing
  in the backend calls Modal's API, so no Modal token is stored in it.

What is different from EC2, and worth knowing before relying on it:

- **A crash can lose recent writes.** The databases are on the container's disk and copied to
  the Volume every `IA_SNAPSHOT_S` seconds (30) and at a clean shutdown. A container that is
  killed loses what was written since the last copy. `traffic.duckdb` is copied at shutdown only.
- **The cache is exact by purging, not by key.** `src/edge_vercel.ts` lists the cases it
  refuses to cache to keep that safe; as a bound on anything missed, entries expire after
  `IA_VERCEL_EDGE_TTL_S` (300). While Vercel's API is unreachable, copies cached earlier can be
  stale for up to that long, and new answers are cached for a second only.
- **One container.** The queue is a SQLite file, so the backend cannot scale out; size it with
  `memory` in `modal/app.py` and `IA_CONCURRENCY`.
- **Admins on `/info`** may briefly get the public (less detailed) copy from Vercel's cache.

What has been tested: on this code, locally with the mock engine against a stand-in for
Vercel's API: the origin secret, the cache headers and tags, the purge before a write is
answered, recovery after a failed purge, ban rules added and removed, snapshots, and a
restore into an empty data directory. Not tested: `hosted.sh`, `modal/app.py` and
`vercel/vercel.json` against the real services, and Claude Code running inside a Modal container.

