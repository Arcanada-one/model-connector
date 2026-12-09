#!/usr/bin/env bash
# Model Connector — production deploy.
#
# INFRA-0417: this was a 40-line script inlined into an `appleboy/ssh-action`
# step, executed over SSH against a host named by the DEPLOY_HOST secret. Three
# things were wrong with that shape, independently of which machine it pointed
# at:
#
#   * The deploy target was invisible. Nothing in the workflow said which
#     machine would be changed, so it could not be reviewed and could not be
#     moved without editing a secret. SEC-0063 exists because of exactly this:
#     a host is selected by a runner label, never by an address in config.
#   * The deploy logic was not in the repository. It lived in a YAML string, so
#     it was not lintable, not testable, and not diffable as code.
#   * The job held an SSH private key with shell access to a production host.
#
# It now runs as root from the broker's own checkout, on a host-unique label.
# The runner supplies no content: not this script, not the compose files, not
# the environment.
#
# Behaviour is otherwise unchanged from the inline version — the same build,
# the same overlay, the same three post-deploy assertions, in the same order.
set -euo pipefail

cd "$(dirname "$0")/.."   # repo root == the broker checkout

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

# CONN-0073: layer the codex overlay so codex env (CODEX_BINARY_PATH,
# CODEX_HOME, CODEX_VAULT_ROLE_ID, CODEX_VAULT_SECRET_ID) and the codex-bin /
# dev-shm volumes are applied to the model-connector container alongside the
# codex-sidecar service.
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.codex.yml)

# Prepare the image while the existing issuer still serves. A failed or cancelled
# build must not remove the running service before a replacement exists.
# A2-228: bake the deployed commit into the image so /health can name it. Read from the
# broker's own checkout, which is the thing being deployed. A checkout that cannot answer
# leaves this empty, and /health then reports no build rather than a wrong one.
MC_BUILD_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
export MC_BUILD_SHA
echo "[deploy] building MC_BUILD_SHA=${MC_BUILD_SHA:-(unknown)}"

"${COMPOSE[@]}" build

CONTAINER="model-connector-model-connector-1"
PREV_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${CONTAINER}" 2>/dev/null || true)"
APP_IMAGE="$(docker inspect --format '{{.Config.Image}}' "${CONTAINER}" 2>/dev/null || true)"
PREV_TAG=""
if [[ -n "${PREV_IMAGE_ID}" && -n "${APP_IMAGE}" ]]; then
  PREV_TAG="${APP_IMAGE%%:*}:previous"
  docker tag "${PREV_IMAGE_ID}" "${PREV_TAG}"
fi

POLL_ATTEMPTS="${DEPLOY_POLL_ATTEMPTS:-30}"
POLL_INTERVAL="${DEPLOY_POLL_INTERVAL:-2}"

rollback() {
  local reason="$1"
  echo "FAIL: ${reason}" >&2
  if [[ -n "${PREV_TAG}" && -n "${APP_IMAGE}" ]]; then
    echo "[deploy] rolling back ${APP_IMAGE} to ${PREV_TAG}" >&2
    docker tag "${PREV_TAG}" "${APP_IMAGE}" >&2 || true
    "${COMPOSE[@]}" up -d --no-build --force-recreate >&2 || true

    local rb_verified=0
    local rb_health="unknown"
    local rb_health_json=""
    local rb_attempt
    for ((rb_attempt = 1; rb_attempt <= POLL_ATTEMPTS; rb_attempt++)); do
      rb_health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${CONTAINER}" 2>/dev/null || true)"
      if [[ "${rb_health}" == "healthy" ]]; then
        rb_health_json="$(curl -fsS --max-time 5 http://127.0.0.1:3900/health 2>/dev/null || true)"
        if [[ -n "${rb_health_json}" ]] && python3 - "${rb_health_json}" <<'PY'
import json
import sys

try:
    health = json.loads(sys.argv[1])
except ValueError:
    sys.exit(1)

if not isinstance(health, dict) or health.get("status") != "ok":
    sys.exit(1)
PY
        then
          rb_verified=1
          break
        fi
      fi
      sleep "${POLL_INTERVAL}"
    done
    if [[ "${rb_verified}" == 1 ]]; then
      echo "[deploy] rollback verified healthy (${PREV_TAG})" >&2
    else
      echo "[deploy] WARNING: rollback health verification failed (health=${rb_health:-unknown})" >&2
    fi
  else
    echo "[deploy] no :previous image captured; skipping rollback" >&2
  fi
  exit 1
}

"${COMPOSE[@]}" up -d --no-build

# entrypoint.sh runs `prisma migrate deploy` before exec'ing node, so /health
# only comes up after pending migrations succeed. Poll Docker health + /health
# build SHA + /health/ready checks, and roll back to :previous on failure.
verified=0
health_status="unknown"
for ((attempt = 1; attempt <= POLL_ATTEMPTS; attempt++)); do
  health_status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${CONTAINER}" 2>/dev/null || true)"
  if [[ "${health_status}" == "healthy" ]]; then
    health_json="$(curl -fsS --max-time 5 http://127.0.0.1:3900/health 2>/dev/null || true)"
    ready_json="$(curl -fsS --max-time 5 http://127.0.0.1:3900/health/ready 2>/dev/null || true)"
    if [[ -n "${health_json}" && -n "${ready_json}" ]] && python3 - "${MC_BUILD_SHA}" "${health_json}" "${ready_json}" <<'PY'
import json
import sys

expected_sha = sys.argv[1].strip().lower()
try:
    health = json.loads(sys.argv[2])
    ready = json.loads(sys.argv[3])
except ValueError:
    sys.exit(1)

if not isinstance(health, dict) or not isinstance(ready, dict):
    sys.exit(1)

build = health.get("build")
build_sha = ((build.get("sha") if isinstance(build, dict) else "") or "").strip().lower()
checks = ready.get("checks")
if not isinstance(checks, dict):
    sys.exit(1)
if not expected_sha or health.get("status") != "ok" or build_sha != expected_sha:
    sys.exit(1)
if checks.get("database") != "ok" or checks.get("requiredProviders") != "ok":
    sys.exit(1)
PY
    then
      verified=1
      break
    fi
  fi
  sleep "${POLL_INTERVAL}"
done

if [[ "${verified}" != 1 ]]; then
  rollback "Model Connector readiness verification failed (health=${health_status:-unknown})"
fi

docker exec "${CONTAINER}" sh -c \
  'test -n "$CODEX_BINARY_PATH" && test -n "$CODEX_HOME" && test -n "$CODEX_VAULT_ROLE_ID" && test -n "$CODEX_VAULT_SECRET_ID"' \
  || rollback "CONN-0073: codex overlay env not applied"

# ARAS-0058: assert the billing switch actually reached the running container.
# It used to be set by hand and declared nowhere, so a rebuild of .env from the
# template would drop it — and the symptom of dropping it is that everything
# keeps working, for free. Deliberately fatal rather than a warning: a warning
# in a deploy log is indistinguishable from the silence it is meant to replace.
docker exec "${CONTAINER}" sh -c 'test -n "$BILLING_ENFORCED"' || {
  echo "FAIL ARAS-0058: BILLING_ENFORCED is not set in the container env." >&2
  echo "  Add an explicit BILLING_ENFORCED=<true|false> line to the root-owned" >&2
  echo "  env file the broker installs — the schema default (false) means an" >&2
  echo "  absent value disables billing SILENTLY, which is the exact failure" >&2
  echo "  this check exists to make loud." >&2
  rollback "ARAS-0058: BILLING_ENFORCED missing"
}
echo "ARAS-0058: BILLING_ENFORCED=$(docker exec "${CONTAINER}" printenv BILLING_ENFORCED)"

# The embedding endpoint is declared above; assert it reached the running
# container. Presence only: the check never prints the value.
docker exec "${CONTAINER}" sh -c 'test -n "$EMBEDDING_API_URL"' || \
  rollback "EMBEDDING_API_URL is not set in the container env."
echo "EMBEDDING_API_URL: present in container env"

IMAGE_DIGEST="$(docker inspect --format '{{.Image}}' "${CONTAINER}" 2>/dev/null || true)"
DEPLOY_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "DEPLOY_VERIFIED_READY sha=${MC_BUILD_SHA:-(unknown)} digest=${IMAGE_DIGEST:-(unknown)} timestamp=${DEPLOY_UTC}"

echo "Deploy successful: $("${COMPOSE[@]}" ps --format '{{.Name}} {{.Status}}')"
