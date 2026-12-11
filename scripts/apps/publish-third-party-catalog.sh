#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
work="$(mktemp -d "${TMPDIR:-/var/tmp}/adea-app-index.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
catalog="$work/catalog.v1.json"

TMPDIR="$work" bun scripts/apps/crawl-app-catalog.ts "$catalog"
cf r2 objects put apps/third-party/catalog.v1.json \
  --bucket-name adea-releases --file "$catalog" --content-type application/json -q
