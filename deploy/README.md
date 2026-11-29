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
