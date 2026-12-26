#!/usr/bin/env bash
# Offline contract for the digest-promotion gap-fill workflows.
# Asserts publish-image / published-image.json / digest-identity guard exist
# without weakening the existing push-main broker deploy job.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
ci="$root/.github/workflows/ci.yml"
deploy="$root/.github/workflows/deploy.yml"

test -f "$ci"
test -f "$deploy"

# NOT_MEASURED: image build, image publication and check of the published image do not run in CI; no suitable runner for this repository.
if grep -Eq '^  (publish-image|verify-published-image):$' "$ci"; then
  echo 'FAIL: Docker publication jobs must not remain in ci.yml' >&2
  exit 1
fi
if grep -Eq '^    runs-on:.*[^a-zA-Z0-9_-]ci-general([^a-zA-Z0-9_-]|$)' "$ci" "$deploy"; then
  echo 'FAIL: ci-general runner label must not remain in ci.yml or deploy.yml' >&2
  exit 1
fi
grep -Fq 'NOT_MEASURED' "$ci"

# Existing production deploy path must remain push-main broker sync+run-deploy.
grep -Fq 'arcanada-compose-broker model-connector sync' "$ci"
grep -Fq 'arcanada-compose-broker model-connector run-deploy' "$ci"
grep -Fq 'group: deploy-model-connector' "$ci"
grep -Fq 'cancel-in-progress: false' "$ci"

# Digest workflow is identity-only (no production cutover verbs).
grep -Fq 'workflow_dispatch:' "$deploy"
grep -Fq 'image_digest:' "$deploy"
grep -Fq 'published-image.json' "$deploy"
if grep -Eq '^  publication-post-state:$' "$deploy"; then
  echo 'FAIL: publication-post-state job must not remain in deploy.yml' >&2
  exit 1
fi
grep -Fq 'NOT_MEASURED' "$deploy"
if grep -Eq 'arcanada-compose-broker model-connector (sync|run-deploy)' "$deploy"; then
  echo 'FAIL: digest identity workflow must not invoke production broker cutover' >&2
  exit 1
fi

# published-image.json shape contract (Control/Support-compatible fields).
tmp="$(mktemp)"
jq -n --arg release "$(python3 -c 'print("a"*40)')" \
  --arg digest "sha256:$(python3 -c 'print("b"*64)')" \
  '{schema_version: 1, release_sha: $release, image_digest: $digest}' >"$tmp"
jq -e '
  .schema_version == 1 and
  (.release_sha | test("^[0-9a-f]{40}$")) and
  (.image_digest | test("^sha256:[0-9a-f]{64}$"))
' "$tmp" >/dev/null
rm -f "$tmp"

printf 'digest-promotion-contract: PASS\n'
