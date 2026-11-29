#!/usr/bin/env bash
# Rewrite a rendered nginx site config (see deploy/README.md) for an nginx without the njs
# module: the edge-cache variables become constants ("not synced"), the sync
# endpoints answer 404, and the gateway falls back to TTL caching + ia_fresh.
set -euo pipefail
f="$1"
sed -i \
  -e '/^js_import /d' \
  -e '/^js_shared_dict_zone /d' \
  -e 's/^js_set \$ia_edge_key .*/map "" $ia_edge_key { default ""; }/' \
  -e 's/^js_set \$ia_edge_skip .*/map "" $ia_edge_skip { default "1"; }/' \
  -e 's/^js_set \$ia_edge_bypass .*/map "" $ia_edge_bypass { default ""; }/' \
  -e 's/{ js_content ia_edge\.[a-z]*; }/{ return 404; }/' \
  "$f"
