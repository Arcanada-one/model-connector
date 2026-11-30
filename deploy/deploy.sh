#!/usr/bin/env bash
# Prepare the exact candidate in the broker's owned checkout.
# The installed broker owns activation and recovery.
set -euo pipefail

[[ $# -eq 2 && "$1" =~ ^[a-f0-9]{40}$ && "$2" == /* ]] ||
  { echo 'Usage: deploy.sh <candidate SHA> <broker image override>' >&2; exit 1; }
candidate="$1"
image_override="$2"
cd "$(dirname "$0")/.."
[[ "$(git rev-parse --verify HEAD)" == "$candidate" ]] ||
  { echo 'Candidate checkout mismatch' >&2; exit 1; }

if [[ ! -f .env ]]; then
  echo "FATAL: .env missing. The broker installs it on sync; run sync first." >&2
  exit 1
fi

# INFRA-0280 moved Redis from Arcana-KB to Arcana-DBS. Migrate only the known
# stale endpoint and preserve every other value in the env file.
if grep -qx 'REDIS_HOST=100.70.137.104' .env; then
  sed -i 's/^REDIS_HOST=100\.70\.137\.104$/REDIS_HOST=100.97.136.74/' .env
fi
grep -qx 'REDIS_HOST=100.97.136.74' .env \
  || { echo 'FAIL: REDIS_HOST does not point to Arcana-DBS'; exit 1; }

# Embedding endpoint declaration. The container env is the root-owned file the
# broker installs as .env; nothing in the repository declared EMBEDDING_API_URL
# for production, so the service ran on a code default that is being removed.
# Declare today's effective value here, in reviewed code, instead of editing the
# host file. Only an ABSENT or BLANK key is filled: a value an operator set is
# kept, and the old default also applied to a blank value, so a blank is filled
# too. The value is a mesh address, not a secret; only presence is asserted.
EMBEDDING_API_URL_DECLARED='http://100.90.7.20:8300'
embedding_blank=$'^EMBEDDING_API_URL=(""|\'\'|[[:space:]]*)$'
sed -i -E "/${embedding_blank}/d" .env
if ! grep -q '^EMBEDDING_API_URL=' .env; then
  [[ -z "$(tail -c1 .env)" ]] || printf '\n' >> .env
  printf 'EMBEDDING_API_URL=%s\n' "${EMBEDDING_API_URL_DECLARED}" >> .env
fi
[[ "$(grep -c '^EMBEDDING_API_URL=.\+' .env)" == 1 ]] \
  || { echo 'FAIL: EMBEDDING_API_URL must be declared exactly once with a value'; exit 1; }

MC_BUILD_SHA="$candidate" docker compose -p model-connector \
  -f docker-compose.yml -f docker-compose.codex.yml -f "$image_override" build
