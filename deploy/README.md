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
| `site/APP.md`, `app.json`, `models.json`, a new migration | `sudo systemctl reload ia-worker ia-gateway` (a new [release](../docs/reference.md#releases): `sudo ia releases`, and `sudo ia rollback` if it goes wrong) |
| anything under `src/` | `sudo systemctl restart ia-worker ia-gateway` |
| `site/public/` | nothing (nginx serves the files), but refresh the `.gz` copies |
| `deploy/nginx/` | render and install as above |
| `/etc/intelligent-app/env` | `sudo systemctl restart ia-worker ia-gateway` |

Or re-run `sudo deploy/setup.sh` from the checkout, which does all of it.

## Hosted: Vercel in front of Modal

The same code without a machine of your own. One command does all of it, and is also how
you deploy new code:

```bash
deploy/hosted.sh            # asks for the Anthropic API key on the first run
deploy/hosted.sh --mock     # no key: a scripted stand-in answers instead of the model
```

What it does, in order:

1. Creates `deploy/.env.hosted` from `hosted.env.example` and generates the origin secret,
   the client salt and the admin token. Asks for `ANTHROPIC_API_KEY` if it isn't there or in
   your shell.
2. Finds the `modal` and `vercel` CLIs (falling back to `uvx modal` and `npx vercel`) and
   logs you in to either if needed.
3. Links the Vercel project `thinking-backend`, creating it if there is none, and records
   its ids.
4. Writes the settings to the Modal Secret `thinking-backend`, deploys `modal/app.py`, reads
   the backend's URL from the output and waits for `/_ia/health`.
5. Sets `IA_ORIGIN_URL` and `IA_ORIGIN_SECRET` on the Vercel project, deploys `site/public`
   with the routes in `vercel.json`, and checks `/healthz` through Vercel.

`deploy/hosted.sh modal` and `deploy/hosted.sh vercel` do one half. The Modal half has been run
on a real account (through the Deploy to Modal workflow); the Vercel half and the all-in-one
run have **not been run against real accounts yet**. When Modal skips a deploy because the
code is unchanged, the script restarts the container so changed settings still take effect.

| File | What it is |
|---|---|
| `hosted.sh` | The steps above. Safe to re-run. |
| `hosted.env.example` | Settings and credentials; the script copies it to `deploy/.env.hosted` (ignored by git) and fills it in. |
| `modal/app.py` | One always-on container running `src/serve.ts`: gateway and worker in one process, databases on local disk, copied to a Modal Volume. |
| `../vercel.json` | The static site plus routes that pass `/api/` and the public parts of `/_ia/` to the backend, adding the origin secret. At the repository root so Vercel's Git integration and the Deploy button find it. |
| `../.vercelignore` | Keeps the upload to `site/public` and `vercel.json`. |

**With the two buttons** in the main README, no terminal needed:

- *Deploy to Modal* is `../.github/workflows/deploy-modal.yml`, run by hand from a fork (or from
  the repository itself, if it is already yours), and again on every push to `main` that changes what the backend is built from (the
  workflow's `paths` list). It
  takes `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` and `IA_ORIGIN_SECRET` (and optionally
  `ANTHROPIC_API_KEY`, `IA_ADMIN_TOKEN`) as repository secrets, runs `deploy/hosted.sh modal`
  and writes the backend's URL to the run's summary. You choose `IA_ORIGIN_SECRET` yourself
  because a workflow's log can be public, so the script never prints it there.
- *Deploy to Vercel* is Vercel's own button. It asks for `IA_ORIGIN_URL` and
  `IA_ORIGIN_SECRET` and builds the frontend from Git on every push.

### When it doesn't work

| What you see | Cause |
|---|---|
| The site loads but says "The site is having trouble", and `/healthz` and `/api/me` answer Vercel's `404 NOT_FOUND` | `IA_ORIGIN_URL` isn't set for Production, or was set after the last deploy. Set it and redeploy. |
| `/healthz` answers 403 | `IA_ORIGIN_SECRET` on Vercel differs from the repository secret. |
| `/healthz` answers 502, or times out | The backend isn't running. Look at the app's logs on modal.com, or `modal app logs thinking-backend`. |
| `/healthz` says `"engine":"mock"` | The last deploy ran with **mock** ticked. Add `ANTHROPIC_API_KEY` and run the workflow again without it. |
| `/healthz` says `"model_auth_ok":false` | The model refused the key on a run in the last five minutes. Check `ANTHROPIC_API_KEY` and run the workflow again. |

A backend deployed this way has no Vercel API token until you add `VERCEL_TOKEN`,
`VERCEL_PROJECT_ID`, `VERCEL_ORG_ID` and `IA_PUBLIC_HOST` as repository secrets and run the
workflow again. The two paths don't mix: the workflow starts from the secrets each time and
does not read a `deploy/.env.hosted` from your machine.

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

- **Vercel**, optional: `VERCEL_TOKEN` (the script fills in `VERCEL_PROJECT_ID`, `VERCEL_ORG_ID`
  and `IA_PUBLIC_HOST`). Used for exactly three calls: delete cache by tag, read the
  firewall's IP rules, add or remove one. Without the token the site still works, with answers
  cached for a second or two and bans recorded but not enforced. Put it in
  `deploy/.env.hosted` and run the script again. The token stays in the gateway process;
  agents run with a filtered environment and never see it.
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
- **A deploy replaces the container.** `hosted.sh` stops the old one (`modal deploy --strategy
  recreate`), which takes its last snapshot on the way out; requests in those seconds wait or
  fail, and clients holding a job id keep polling.
- **One container.** The queue is a SQLite file, so the backend cannot scale out; size it with
  `memory` in `modal/app.py` and `IA_CONCURRENCY`.
- **Admins on `/info`** may briefly get the public (less detailed) copy from Vercel's cache.

What has been tested: on this code, locally with the mock engine against a stand-in for
Vercel's API: the origin secret, the cache headers and tags, the purge before a write is
answered, recovery after a failed purge, ban rules added and removed, snapshots, and a
restore into an empty data directory. `vercel.json` builds with `vercel build` (Vercel CLI
68), `modal/app.py` loads against the Modal SDK (1.6), and `hosted.sh` runs end to end
against stand-ins for the two CLIs. Not tested: any of it against the real services, and
Claude Code running inside a Modal container.
