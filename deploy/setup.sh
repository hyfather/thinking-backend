#!/usr/bin/env bash
# Set up (or update) thinking-backend on one EC2 instance. Run it from a checkout of
# this repository, anywhere except the install directory (/opt/intelligent-app):
#
#   sudo ANTHROPIC_API_KEY=sk-ant-... deploy/setup.sh      # real agents
#   sudo deploy/setup.sh --mock                             # no model, try the stack
#
# It installs nginx and Node, copies this checkout to /opt/intelligent-app, installs
# the nginx site (deploy/nginx/), the systemd units (deploy/systemd/), the IP-ban
# helper (deploy/ia-nginx-bans) and the `ia` command, and (re)starts the services.
# Secrets go to /etc/intelligent-app/env and data to /var/lib/intelligent-app;
# neither is ever in the repository.
#
# Safe to re-run: after a `git pull`, run it again to deploy the new code. It
# drains the worker gracefully (running agent jobs finish or are re-queued).
#
# Supports Amazon Linux 2023 (dnf) and Ubuntu/Debian (apt).
set -euo pipefail

APP_DIR=/opt/intelligent-app
DATA_DIR=/var/lib/intelligent-app
ETC_DIR=/etc/intelligent-app
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # this checkout
NODE_MAJOR=24
MOCK=0

for arg in "$@"; do
  case "$arg" in
    --mock) MOCK=1 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
# The install directory is a copy that this script overwrites and hands to root.
# Running from inside it would copy the directory onto itself.
[[ "$SRC_DIR" != "$APP_DIR" ]] || { echo "run this from a checkout outside $APP_DIR (for example ~/thinking-backend)" >&2; exit 1; }
say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

# ---------------------------------------------------------------- packages
say "Installing packages"
if command -v dnf >/dev/null; then
  PKG=dnf
  dnf install -y -q nginx nginx-mod-njs rsync tar gzip >/dev/null
elif command -v apt-get >/dev/null; then
  PKG=apt
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq nginx libnginx-mod-http-js rsync curl ca-certificates gnupg >/dev/null 2>&1 \
    || apt-get install -y -qq nginx rsync curl ca-certificates gnupg >/dev/null   # njs: see the nginx step
else
  echo "unsupported OS: need dnf or apt-get" >&2; exit 1
fi

node_ok() {
  command -v node >/dev/null || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'
}
if ! node_ok; then
  say "Installing Node.js $NODE_MAJOR (NodeSource)"
  if [[ $PKG == dnf ]]; then
    curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
    dnf install -y -q nodejs >/dev/null
  else
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
fi
node_ok || { echo "Node.js >= 22.18 is required (found $(node -v 2>/dev/null || echo none))" >&2; exit 1; }
NODE_BIN="$(command -v node)"
echo "node $(node -v) at $NODE_BIN"

# ---------------------------------------------------------------- user, dirs
say "Creating user and directories"
id ia >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR/home" --shell /usr/sbin/nologin ia
install -d -o ia -g ia -m 750 "$DATA_DIR" "$DATA_DIR/home"
install -d -o root -g root -m 755 "$APP_DIR"
install -d -o root -g root -m 700 "$ETC_DIR"

# ---------------------------------------------------------------- code
say "Deploying code to $APP_DIR"
rsync -a --delete \
  --exclude node_modules --exclude .data --exclude .git \
  "$SRC_DIR/" "$APP_DIR/"
# The commit being deployed: each release carries it on /info and in `ia releases` (src/releases.ts).
# rev-parse only reads refs: as root it runs none of the checkout's hooks or fsmonitor.
git -c safe.directory="$SRC_DIR" -C "$SRC_DIR" rev-parse --short HEAD > "$APP_DIR/REVISION" 2>/dev/null || rm -f "$APP_DIR/REVISION"
(cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
# Precompressed copies of the static frontend: nginx serves them with gzip_static, no CPU per request.
find "$APP_DIR/site/public" -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' -o -name '*.json' \) -size +512c \
  -exec sh -c 'gzip -9 -k -f -n "$1"' _ {} \;
chown -R root:root "$APP_DIR"
chmod -R a+rX "$APP_DIR"

# ---------------------------------------------------------------- config
ENV_FILE="$ETC_DIR/env"
if [[ ! -f $ENV_FILE ]]; then
  say "Writing $ENV_FILE"
  sed -e "s#^IA_SITE_DIR=.*#IA_SITE_DIR=$APP_DIR/site#" -e "s#^IA_DATA_DIR=.*#IA_DATA_DIR=$DATA_DIR#" \
    "$SRC_DIR/deploy/env.example" > "$ENV_FILE"
  echo "IA_CLIENT_SALT=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> "$ENV_FILE"
fi
# Token that opens the dashboard (/_ia/dash) from outside this machine.
grep -qE '^IA_ADMIN_TOKEN=.+' "$ENV_FILE" || echo "IA_ADMIN_TOKEN=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> "$ENV_FILE"
chmod 600 "$ENV_FILE"
set_env() { # set_env KEY VALUE: replace or append
  if grep -qE "^#? ?$1=" "$ENV_FILE"; then sed -i "s#^\#\? \?$1=.*#$1=$2#" "$ENV_FILE"; else echo "$1=$2" >> "$ENV_FILE"; fi
}
[[ -n "${ANTHROPIC_API_KEY:-}" ]] && set_env ANTHROPIC_API_KEY "$ANTHROPIC_API_KEY" && echo "ANTHROPIC_API_KEY saved"
[[ -n "${AI_GATEWAY_API_KEY:-}" ]] && set_env AI_GATEWAY_API_KEY "$AI_GATEWAY_API_KEY" && echo "AI_GATEWAY_API_KEY saved"
[[ $MOCK == 1 ]] && set_env IA_ENGINE mock && echo "IA_ENGINE=mock (no model calls)"

if grep -qE '^IA_ENGINE=claude' "$ENV_FILE" \
  && ! grep -qE '^(ANTHROPIC_API_KEY=.+|AI_GATEWAY_API_KEY=.+|CLAUDE_CODE_USE_BEDROCK=1|CLAUDE_CODE_USE_VERTEX=1|ANTHROPIC_AUTH_TOKEN=.+)' "$ENV_FILE"; then
  NEED_CREDS=1
fi

# ---------------------------------------------------------------- kernel / limits
say "Tuning kernel network settings"
cat > /etc/sysctl.d/90-intelligent-app.conf <<'EOF'
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
net.ipv4.ip_local_port_range = 10240 65535
net.ipv4.tcp_tw_reuse = 1
fs.file-max = 262144
EOF
sysctl -q --system >/dev/null 2>&1 || true

# ---------------------------------------------------------------- systemd
say "Installing systemd units"
for unit in ia-worker ia-gateway; do
  sed -e "s#__APP_DIR__#$APP_DIR#g" -e "s#__NODE__#$NODE_BIN#g" \
    "$SRC_DIR/deploy/systemd/$unit.service" > "/etc/systemd/system/$unit.service"
done
# IP bans: a root helper turns the worker's list into nginx config (see src/bans.ts).
install -m 755 "$SRC_DIR/deploy/ia-nginx-bans" /usr/local/sbin/ia-nginx-bans
install -m 644 "$SRC_DIR/deploy/systemd/ia-bans.path" "$SRC_DIR/deploy/systemd/ia-bans.service" /etc/systemd/system/
[[ -f /etc/nginx/ia-bans.conf ]] || echo "# no banned addresses yet" > /etc/nginx/ia-bans.conf
cat > /usr/local/bin/ia <<EOF
#!/usr/bin/env bash
# Operator CLI for intelligent-app. Try: sudo ia status
set -a; . $ENV_FILE; set +a
cd $APP_DIR && exec sudo -E -u ia $NODE_BIN --disable-warning=ExperimentalWarning src/cli.ts "\$@"
EOF
chmod 755 /usr/local/bin/ia
systemctl daemon-reload

# ---------------------------------------------------------------- nginx
say "Configuring nginx"
install -d -m 755 /var/cache/nginx/ia
# The cache must be writable by nginx's worker user, or cached responses come
# back empty. Take the user from nginx.conf (www-data on Ubuntu, nginx on AL2023).
NGINX_USER=$(sed -n 's/^[[:space:]]*user[[:space:]]\+\([^ ;]\+\).*/\1/p' /etc/nginx/nginx.conf | head -1)
[[ -z $NGINX_USER ]] && NGINX_USER=$( [[ $PKG == apt ]] && echo www-data || echo nginx )
chown -R "$NGINX_USER" /var/cache/nginx/ia
sed -e "s#__SITE_DIR__#$APP_DIR/site#g" -e "s#__APP_DIR__#$APP_DIR#g" "$SRC_DIR/deploy/nginx/intelligent-app.conf" > /etc/nginx/conf.d/intelligent-app.conf
# The coherent edge cache needs njs. Without it, run with TTL caching only: the
# njs variables become constants, so the edge never looks "synced" to the gateway.
if ! ls /usr/share/nginx/modules/*js*.conf /etc/nginx/modules-enabled/*js*.conf >/dev/null 2>&1; then
  echo "WARNING: nginx njs module not installed (nginx-mod-njs / libnginx-mod-http-js): coherent edge cache off, TTL caching only" >&2
  "$SRC_DIR/deploy/nginx/without-njs.sh" /etc/nginx/conf.d/intelligent-app.conf
fi
# Hosts with IPv6 disabled can't open [::]:80; nginx would refuse to start.
[[ -f /proc/net/if_inet6 ]] || sed -i '/listen \[::\]:80/d' /etc/nginx/conf.d/intelligent-app.conf
# The distro's default server also claims port 80.
rm -f /etc/nginx/sites-enabled/default
if grep -q 'listen.*80 default_server' /etc/nginx/nginx.conf 2>/dev/null; then
  cp -n /etc/nginx/nginx.conf /etc/nginx/nginx.conf.orig
  sed -i 's/\(listen.*80\) default_server/\1/' /etc/nginx/nginx.conf
fi
# More connections per worker than the distro default (512-1024).
sed -i 's/worker_connections [0-9]\+;/worker_connections 8192;/' /etc/nginx/nginx.conf
grep -q worker_rlimit_nofile /etc/nginx/nginx.conf || sed -i '0,/^worker_processes/s//worker_rlimit_nofile 65536;\n&/' /etc/nginx/nginx.conf
nginx -t

# ---------------------------------------------------------------- start
say "Starting services"
systemctl enable -q nginx ia-worker ia-gateway
systemctl enable -q --now ia-bans.path
systemctl restart ia-worker      # graceful: drains running jobs first
systemctl restart ia-gateway
systemctl reload nginx 2>/dev/null || systemctl restart nginx

for _ in $(seq 1 30); do
  if curl -fs -o /dev/null http://127.0.0.1/healthz; then HEALTHY=1; break; fi
  sleep 1
done

say "Done"
if [[ ${HEALTHY:-0} == 1 ]]; then
  echo "Health check OK: http://127.0.0.1/healthz"
else
  echo "Health check did not pass yet. Look at: journalctl -u ia-worker -u ia-gateway -n 50"
fi
PUBLIC_IP=$(curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $(curl -fsS -m 2 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null)" http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || true)
cat <<EOF

  Site:     http://${PUBLIC_IP:-<this-instance>}/        (open port 80 in the security group)
  Dashboard: http://${PUBLIC_IP:-<this-instance>}/_ia/dash?token=$(sed -n 's/^IA_ADMIN_TOKEN=//p' "$ENV_FILE")
            (keep the token private; it is also in $ENV_FILE)
  Status:   sudo ia status
  Logs:     journalctl -fu ia-worker -u ia-gateway
  Config:   $ENV_FILE  (then: sudo systemctl restart ia-worker ia-gateway)
  App:      $APP_DIR/site/APP.md and app.json  (edit in the repo, then re-run this script)
EOF
if [[ ${NEED_CREDS:-0} == 1 ]]; then
  cat <<EOF

  !! No model credentials yet. Either add ANTHROPIC_API_KEY to $ENV_FILE, or attach an
     instance role with Bedrock access and set CLAUDE_CODE_USE_BEDROCK=1 and AWS_REGION.
     Then: sudo systemctl restart ia-worker
EOF
fi
