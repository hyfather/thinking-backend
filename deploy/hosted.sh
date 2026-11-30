#!/usr/bin/env bash
# Deploy thinking-backend hosted: the backend on Modal, Vercel in front of it.
# (The other way to run it, and the preferred one, is one EC2 instance: deploy/setup.sh.)
#
#   cp deploy/hosted.env.example deploy/.env.hosted     # fill in
#   deploy/hosted.sh                                    # both; or: deploy/hosted.sh modal | vercel
#
# Needs the two CLIs, logged in: `pip install modal && modal setup`, `npm i -g vercel`,
# and a Vercel project to deploy to (`vercel project add <name>`; its ids go in the env file).
# Safe to re-run: it is also how you deploy new code.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO/deploy/.env.hosted"
WHAT="${1:-all}"
SECRET_NAME=thinking-backend
say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { echo "$*" >&2; exit 1; }

[[ $WHAT == all || $WHAT == modal || $WHAT == vercel ]] || die "usage: deploy/hosted.sh [modal|vercel]"
[[ -f $ENV_FILE ]] || die "missing $ENV_FILE (copy deploy/hosted.env.example and fill it in)"

get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }
put() { # put KEY VALUE: replace or append
  if grep -qE "^$1=" "$ENV_FILE"; then sed -i.bak "s#^$1=.*#$1=$2#" "$ENV_FILE" && rm -f "$ENV_FILE.bak"; else echo "$1=$2" >> "$ENV_FILE"; fi
}
rand() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

chmod 600 "$ENV_FILE"
[[ -n "$(get IA_ORIGIN_SECRET)" ]] || put IA_ORIGIN_SECRET "$(rand 32)"
[[ -n "$(get IA_CLIENT_SALT)" ]] || put IA_CLIENT_SALT "$(rand 16)"
[[ -n "$(get IA_ADMIN_TOKEN)" ]] || put IA_ADMIN_TOKEN "$(rand 18)"

# ---------------------------------------------------------------- Modal
if [[ $WHAT != vercel ]]; then
  command -v modal >/dev/null || die "the modal CLI is not installed (pip install modal && modal setup)"
  say "Updating the Modal Secret \"$SECRET_NAME\""
  # Every KEY=VALUE with a value, except what only this script uses.
  mapfile -t PAIRS < <(grep -E '^[A-Za-z_][A-Za-z0-9_]*=.+' "$ENV_FILE" | grep -vE '^IA_ORIGIN_URL=')
  modal secret create "$SECRET_NAME" "${PAIRS[@]}" --force >/dev/null

  say "Deploying the backend to Modal"
  OUT="$(mktemp)"
  modal deploy "$REPO/deploy/modal/app.py" 2>&1 | tee "$OUT"
  URL="$(grep -oE 'https://[A-Za-z0-9.-]+\.modal\.run' "$OUT" | head -1 || true)"
  rm -f "$OUT"
  if [[ -n $URL ]]; then put IA_ORIGIN_URL "$URL"; fi
  [[ -n "$(get IA_ORIGIN_URL)" ]] || die "could not read the backend's URL from the output above: put it in $ENV_FILE as IA_ORIGIN_URL and run: deploy/hosted.sh vercel"
  echo "backend: $(get IA_ORIGIN_URL)"
fi

# ---------------------------------------------------------------- Vercel
if [[ $WHAT != modal ]]; then
  command -v vercel >/dev/null || die "the vercel CLI is not installed (npm i -g vercel)"
  TOKEN="$(get VERCEL_TOKEN)"; PROJECT="$(get VERCEL_PROJECT_ID)"; ORG="$(get VERCEL_ORG_ID)"; ORIGIN="$(get IA_ORIGIN_URL)"
  [[ -n $TOKEN && -n $PROJECT && -n $ORG ]] || die "VERCEL_TOKEN, VERCEL_PROJECT_ID and VERCEL_ORG_ID are required in $ENV_FILE"
  [[ -n $ORIGIN ]] || die "IA_ORIGIN_URL is empty in $ENV_FILE (run: deploy/hosted.sh modal)"

  say "Setting the Vercel project's environment (where the backend is, and the secret it expects)"
  TEAM_Q=""; [[ $ORG == team_* ]] && TEAM_Q="&teamId=$ORG"
  for KEY in IA_ORIGIN_URL IA_ORIGIN_SECRET; do
    printf '{"key":"%s","value":"%s","type":"encrypted","target":["production","preview"]}' "$KEY" "$(get $KEY)" |
      curl -fsS -o /dev/null -X POST "https://api.vercel.com/v10/projects/$PROJECT/env?upsert=true$TEAM_Q" \
        -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data-binary @- ||
      die "could not set $KEY on the Vercel project (check VERCEL_TOKEN, VERCEL_PROJECT_ID, VERCEL_ORG_ID)"
  done

  say "Deploying the static site and the routes to Vercel"
  STAGE="$(mktemp -d)"
  trap 'rm -rf "$STAGE"' EXIT
  mkdir "$STAGE/public"
  # Only site/public and the routing file are uploaded; no source, no settings.
  (cd "$REPO/site/public" && tar cf - --exclude='*.gz' .) | (cd "$STAGE/public" && tar xf -)
  cp "$REPO/deploy/vercel/vercel.json" "$STAGE/vercel.json"
  (cd "$STAGE" && VERCEL_ORG_ID="$ORG" VERCEL_PROJECT_ID="$PROJECT" vercel deploy --prod --yes --token "$TOKEN")
fi

say "Done"
HOST="$(get IA_PUBLIC_HOST)"
cat <<EOT
  Site:      https://${HOST:-<your Vercel domain>}/
  Health:    https://${HOST:-<your Vercel domain>}/healthz
  Dashboard: https://${HOST:-<your Vercel domain>}/_ia/dash?token=$(get IA_ADMIN_TOKEN)
             (keep the token private; it is also in $ENV_FILE)
  Logs:      modal app logs thinking-backend
  Settings:  $ENV_FILE, then run this script again
EOT
