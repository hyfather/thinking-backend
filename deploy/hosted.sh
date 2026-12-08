#!/usr/bin/env bash
# Deploy thinking-backend hosted: the backend on Modal, Vercel in front of it.
# (The other way to run it is one EC2 instance: deploy/setup.sh.)
#
#   deploy/hosted.sh            # everything: asks for what it needs, safe to re-run
#   deploy/hosted.sh --mock     # no Anthropic key: a scripted stand-in answers instead of the model
#   deploy/hosted.sh modal      # only the backend; prints the two values Vercel needs
#   deploy/hosted.sh vercel     # only the static site and the routes
#
# It needs the two CLIs: `pip install modal` and `npm i -g vercel` (without them
# it falls back to `uvx modal` and `npx vercel`). It logs you in if you aren't,
# creates the Vercel project, and keeps its settings in deploy/.env.hosted
# (ignored by git). Running it again is also how you deploy new code.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO/deploy/.env.hosted"
SECRET_NAME=thinking-backend
WHAT=all
MOCK=0
for arg in "$@"; do
  case "$arg" in
    all | modal | vercel) WHAT="$arg" ;;
    --mock) MOCK=1 ;;
    *) echo "usage: deploy/hosted.sh [modal|vercel] [--mock]" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { echo "$*" >&2; exit 1; }
rand() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }
put() { # put KEY VALUE: replace the line in place, or append
  local tmp
  tmp="$(mktemp)"
  K="$1" V="$2" awk 'index($0, ENVIRON["K"] "=") == 1 { if (!done) print ENVIRON["K"] "=" ENVIRON["V"]; done = 1; next }
    { print } END { if (!done) print ENVIRON["K"] "=" ENVIRON["V"] }' "$ENV_FILE" > "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
}

# ---------------------------------------------------------------- settings
if [[ ! -f $ENV_FILE ]]; then
  cp "$REPO/deploy/hosted.env.example" "$ENV_FILE"
  echo "created deploy/.env.hosted"
fi
chmod 600 "$ENV_FILE"
# Values already in your shell are taken over, so `ANTHROPIC_API_KEY=... deploy/hosted.sh`
# works, and so does a CI job that has them as secrets (.github/workflows/deploy-modal.yml).
for KEY in ANTHROPIC_API_KEY AI_GATEWAY_API_KEY VERCEL_TOKEN VERCEL_PROJECT_ID VERCEL_ORG_ID IA_PUBLIC_HOST IA_ORIGIN_SECRET IA_CLIENT_SALT IA_ADMIN_TOKEN; do
  if [[ -z "$(get $KEY)" && -n "${!KEY:-}" ]]; then put "$KEY" "${!KEY}"; fi
done
[[ -n "$(get IA_ORIGIN_SECRET)" ]] || put IA_ORIGIN_SECRET "$(rand 32)"
[[ -n "$(get IA_CLIENT_SALT)" ]] || put IA_CLIENT_SALT "$(rand 16)"
# In CI the env file starts empty on every run, so a key made up here would be a new one each
# deploy, written over the Modal Secret, and shown to no one: /admin would turn down every key.
# There the key comes from the IA_ADMIN_TOKEN repository secret, or there is none.
if [[ -z "$(get IA_ADMIN_TOKEN)" ]]; then
  if [[ -n "${CI:-}" ]]; then
    echo "::warning::No IA_ADMIN_TOKEN repository secret: the backend runs without an admin key, so /admin and /_ia/dash stay locked. Add the secret and deploy again."
  else
    put IA_ADMIN_TOKEN "$(rand 18)"
  fi
fi
[[ "$(get IA_ENGINE)" == mock ]] && MOCK=1

if [[ $WHAT != vercel && $MOCK == 0 && -z "$(get ANTHROPIC_API_KEY)$(get AI_GATEWAY_API_KEY)$(get CLAUDE_CODE_USE_BEDROCK)$(get CLAUDE_CODE_USE_VERTEX)$(get ANTHROPIC_AUTH_TOKEN)$(get CLAUDE_CODE_OAUTH_TOKEN)" ]]; then
  [[ -t 0 ]] || die "ANTHROPIC_API_KEY is not set: put it in deploy/.env.hosted, or run with --mock to try it without the model"
  printf 'Anthropic API key (console.anthropic.com; input is hidden; empty to deploy with --mock): '
  read -rs REPLY
  echo
  if [[ -n $REPLY ]]; then put ANTHROPIC_API_KEY "$REPLY"; else MOCK=1; fi
fi

# ---------------------------------------------------------------- the two CLIs
MODAL=() VERCEL=()
find_modal() {
  if command -v modal > /dev/null; then MODAL=(modal)
  elif command -v uvx > /dev/null; then MODAL=(uvx modal)
  else die "the modal CLI is not installed: pip install modal"; fi
  if ! "${MODAL[@]}" token info > /dev/null 2>&1; then
    [[ -t 0 ]] || die "not logged in to Modal: run \`modal setup\`, or set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET"
    say "Logging in to Modal"
    "${MODAL[@]}" setup
  fi
}
find_vercel() {
  if command -v vercel > /dev/null; then VERCEL=(vercel)
  elif command -v npx > /dev/null; then VERCEL=(npx --yes vercel@latest)
  else die "the vercel CLI is not installed: npm i -g vercel"; fi
  # With a token in the env file the CLI uses it; otherwise your own login.
  if [[ -n "$(get VERCEL_TOKEN)" ]]; then
    VERCEL_TOKEN="$(get VERCEL_TOKEN)"
    export VERCEL_TOKEN
  elif ! "${VERCEL[@]}" whoami > /dev/null 2>&1; then
    [[ -t 0 ]] || die "not logged in to Vercel: run \`vercel login\`, or put VERCEL_TOKEN in deploy/.env.hosted"
    say "Logging in to Vercel"
    "${VERCEL[@]}" login
  fi
}

# ---------------------------------------------------------------- Vercel: the project
# Before Modal, so the backend is deployed knowing which project's cache and firewall are its own.
link_vercel() {
  if [[ -n "$(get VERCEL_PROJECT_ID)" && -n "$(get VERCEL_ORG_ID)" ]]; then return; fi
  local name link="$REPO/.vercel/project.json"
  name="$(get VERCEL_PROJECT_NAME)"
  name="${name:-thinking-backend}"
  say "Linking the Vercel project \"$name\""
  if ! (cd "$REPO" && "${VERCEL[@]}" link --yes --project "$name"); then
    note "no such project yet: creating it"
    (cd "$REPO" && { "${VERCEL[@]}" project create "$name" || "${VERCEL[@]}" project add "$name"; } && "${VERCEL[@]}" link --yes --project "$name") ||
      die "could not create or link the Vercel project \"$name\" (set VERCEL_PROJECT_NAME in deploy/.env.hosted to use another name)"
  fi
  [[ -f $link ]] || die "vercel link did not write $link"
  put VERCEL_PROJECT_ID "$(sed -n 's/.*"projectId" *: *"\([^"]*\)".*/\1/p' "$link")"
  put VERCEL_ORG_ID "$(sed -n 's/.*"orgId" *: *"\([^"]*\)".*/\1/p' "$link")"
  [[ -n "$(get VERCEL_PROJECT_ID)" && -n "$(get VERCEL_ORG_ID)" ]] || die "could not read the project's ids from $link: put them in deploy/.env.hosted"
}

# ---------------------------------------------------------------- Modal: the backend
deploy_modal() {
  say "Updating the Modal Secret \"$SECRET_NAME\""
  # Every KEY=VALUE that has a value, except what only this script uses.
  local json out url code i
  json="$(mktemp)"
  { grep -E '^[A-Za-z_][A-Za-z0-9_]*=.+' "$ENV_FILE" | grep -vE '^(IA_ORIGIN_URL|VERCEL_PROJECT_NAME)='
    if [[ $MOCK == 1 ]]; then echo "IA_ENGINE=mock"; fi
  } | awk 'BEGIN { printf "{" }
    { k = substr($0, 1, index($0, "=") - 1); v = substr($0, index($0, "=") + 1)
      gsub(/\\/, "\\\\", v); gsub(/"/, "\\\"", v)
      printf "%s\n  \"%s\": \"%s\"", (NR > 1 ? "," : ""), k, v }
    END { print "\n}" }' > "$json"
  # From a file, so no value shows up in the process list.
  "${MODAL[@]}" secret create "$SECRET_NAME" --from-json "$json" --force > /dev/null || { rm -f "$json"; die "could not write the Modal Secret"; }
  rm -f "$json"

  # The commit being deployed: each release carries it on /info (src/releases.ts). Goes up with site/.
  git -C "$REPO" describe --always --dirty=+ > "$REPO/site/REVISION" 2>/dev/null || rm -f "$REPO/site/REVISION"

  say "Deploying the backend to Modal (the first time builds the image: a few minutes)"
  out="$(mktemp)"
  # recreate: the queue and the data are files in one container, so the old one
  # is stopped rather than left serving beside the new one.
  "${MODAL[@]}" deploy --strategy recreate "$REPO/deploy/modal/app.py" 2>&1 | tee "$out"
  url="$(grep -oE 'https://[A-Za-z0-9.-]+\.modal\.[a-z]+' "$out" | grep -v '^https://modal\.com' | head -1 || true)"
  # Modal skips a deploy when the code is unchanged, and the running container keeps the
  # settings it started with. Replace it, so a changed Secret (a new API key) takes effect.
  if grep -qi 'deployment skipped' "$out"; then
    say "Code unchanged: restarting the container so it reads the new settings"
    "${MODAL[@]}" app rollover "$SECRET_NAME" --strategy recreate ||
      note "could not restart it (an old modal CLI? pip install -U modal). Restart by hand: modal app rollover $SECRET_NAME --strategy recreate"
  fi
  rm -f "$out"
  if [[ -n $url ]]; then put IA_ORIGIN_URL "$url"; fi
  url="$(get IA_ORIGIN_URL)"
  [[ -n $url ]] || die "could not read the backend's URL from the output above: put it in deploy/.env.hosted as IA_ORIGIN_URL and run: deploy/hosted.sh vercel"

  say "Waiting for the backend at $url"
  code=000
  for i in $(seq 1 40); do
    code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' -H "x-ia-origin-secret: $(get IA_ORIGIN_SECRET)" "$url/_ia/health" || true)"
    [[ $code == 200 ]] && break
    sleep 5
  done
  if [[ $code == 200 ]]; then note "healthy"; else
    note "no healthy answer yet (last HTTP status: $code). Look at: modal app logs $SECRET_NAME"
  fi
}

# ---------------------------------------------------------------- Vercel: the site and the routes
NEW_HOST=""
deploy_vercel() {
  local origin key out host code
  origin="$(get IA_ORIGIN_URL)"
  [[ -n $origin ]] || die "IA_ORIGIN_URL is empty in deploy/.env.hosted (run: deploy/hosted.sh modal)"
  VERCEL_ORG_ID="$(get VERCEL_ORG_ID)" VERCEL_PROJECT_ID="$(get VERCEL_PROJECT_ID)"
  export VERCEL_ORG_ID VERCEL_PROJECT_ID

  say "Telling Vercel where the backend is, and the secret it expects"
  for key in IA_ORIGIN_URL IA_ORIGIN_SECRET; do
    printf '%s' "$(get $key)" | (cd "$REPO" && "${VERCEL[@]}" env add "$key" --environment production --force --yes > /dev/null) ||
      die "could not set $key on the Vercel project (an old CLI? npm i -g vercel@latest)"
  done

  say "Deploying the site and the routes to Vercel"
  # .vercelignore keeps the upload to site/public and vercel.json: no source, no settings.
  out="$(mktemp)"
  (cd "$REPO" && "${VERCEL[@]}" deploy --prod --yes) 2>&1 | tee "$out"
  host="$(get IA_PUBLIC_HOST)"
  if [[ -z $host ]]; then
    # The production domain if the CLI names it, else the deployment's own address.
    host="$(grep -iE 'aliased|production' "$out" | grep -oE 'https://[A-Za-z0-9.-]+\.vercel\.app' | tail -1 || true)"
    [[ -n $host ]] || host="$(grep -oE 'https://[A-Za-z0-9.-]+\.vercel\.app' "$out" | tail -1 || true)"
    host="${host#https://}"
    if [[ -n $host ]]; then put IA_PUBLIC_HOST "$host"; NEW_HOST="$host"; fi
  fi
  rm -f "$out"
  if [[ -n $host ]]; then
    code="$(curl -s -o /dev/null -m 20 -w '%{http_code}' "https://$host/healthz" || true)"
    if [[ $code == 200 ]]; then note "https://$host/healthz answers through Vercel: healthy"; else
      note "https://$host/healthz answered HTTP $code (the backend may still be starting)"
    fi
  fi
}

case "$WHAT" in
  all)
    find_modal; find_vercel; link_vercel; deploy_modal; deploy_vercel
    # IP bans are per hostname, and the backend was started before the site had one.
    if [[ -n $NEW_HOST && -n "$(get VERCEL_TOKEN)" ]]; then
      say "Restarting the backend so it knows its hostname ($NEW_HOST)"
      deploy_modal
    fi
    ;;
  modal) find_modal; deploy_modal ;;
  vercel) find_vercel; link_vercel; deploy_vercel ;;
esac

say "Done"
if [[ $WHAT == modal ]]; then
  # A CI log may be public: there the secret is the one the job was given, not shown again.
  SHOWN="$(get IA_ORIGIN_SECRET)"
  [[ -z "${CI:-}" ]] || SHOWN="(the IA_ORIGIN_SECRET this job was given)"
  cat << EOT
  The backend answers only requests that carry the origin secret. To put Vercel
  in front of it, run \`deploy/hosted.sh vercel\`, or use the Deploy to Vercel
  button in the README and paste these two values when it asks:

    IA_ORIGIN_URL=$(get IA_ORIGIN_URL)
    IA_ORIGIN_SECRET=$SHOWN

EOT
else
  HOST="$(get IA_PUBLIC_HOST)"
  HOST="${HOST:-<your Vercel domain>}"
  cat << EOT
  Site:      https://$HOST/
  How it runs: https://$HOST/info
  Dashboard: https://$HOST/_ia/dash?token=$(get IA_ADMIN_TOKEN)
  Models:    https://$HOST/admin  (asks for the same token)
             (keep the token private; it is also in deploy/.env.hosted)
EOT
fi
cat << EOT
  Logs:      modal app logs $SECRET_NAME
  Settings:  deploy/.env.hosted, then run this script again
EOT
if [[ $MOCK == 1 ]]; then
  note ""
  note "Running on the mock engine: a script answers, not the model. Put ANTHROPIC_API_KEY"
  note "in deploy/.env.hosted (and remove IA_ENGINE=mock if you set it), then run this again."
fi
if [[ $WHAT != modal && -z "$(get VERCEL_TOKEN)" ]]; then
  note ""
  note "Optional: give the backend a Vercel API token (vercel.com/account/tokens) as VERCEL_TOKEN in"
  note "deploy/.env.hosted and run this again. With it, cached answers are dropped the moment the data"
  note "changes and IP bans reach the Vercel Firewall. Without it, answers are cached for a second or"
  note "two and bans are recorded but not enforced."
fi
