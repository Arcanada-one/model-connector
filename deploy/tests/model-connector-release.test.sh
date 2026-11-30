#!/usr/bin/env bash
# Exact broker entrypoint with deterministic command and state fixtures.
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
export FIXTURE="$fixture"
export PREDECESSOR=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export CANDIDATE=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
PRIOR_APP="sha256:$(printf '1%.0s' {1..64})"
PRIOR_SIDECAR="sha256:$(printf '2%.0s' {1..64})"
NEW_APP="sha256:$(printf '3%.0s' {1..64})"
NEW_SIDECAR="sha256:$(printf '4%.0s' {1..64})"
export PRIOR_APP PRIOR_SIDECAR NEW_APP NEW_SIDECAR
export DEPLOY_CASE=pass
checkout="$fixture/state/model-connector"
state="$fixture/state/.model-connector-release"
mkdir -p "$checkout/.git" "$checkout/deploy" "$fixture/env" "$fixture/bin"
printf '%s\n' candidate-env > "$fixture/env/model-connector.env"

cat > "$checkout/deploy/deploy.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ "$1" == "$CANDIDATE" && -f "$2" ]]
echo build >> "$FIXTURE/calls"
[[ "$DEPLOY_CASE" != build-error ]]
STUB

cat > "$fixture/bin/git" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
FIXTURE="$(cd -- "$(dirname -- "$0")/.." && pwd)"
DEPLOY_CASE="$(cat "$FIXTURE/scenario")"
PREDECESSOR=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
CANDIDATE=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
while [[ "$1" == -C || "$1" == -c ]]; do shift 2; done
case "$1" in
  ls-remote)
    if [[ -f "$FIXTURE/tip" ]]; then
      echo tip-final >> "$FIXTURE/calls"
      case "$DEPLOY_CASE" in
        late-stale) printf '%s\trefs/heads/main\n' "$PREDECESSOR"; exit ;;
        late-error) exit 2 ;;
        late-invalid) echo malformed; exit ;;
      esac
    else
      echo tip-first >> "$FIXTURE/calls"
      : > "$FIXTURE/tip"
      case "$DEPLOY_CASE" in
        early-stale) printf '%s\trefs/heads/main\n' "$PREDECESSOR"; exit ;;
        early-error) exit 2 ;;
        early-invalid) echo malformed; exit ;;
      esac
    fi
    printf '%s\trefs/heads/main\n' "$CANDIDATE" ;;
  rev-parse) cat "$FIXTURE/checkout" ;;
  checkout) printf '%s\n' "${!#}" > "$FIXTURE/checkout" ;;
  diff)
    if [[ "$*" != *--cached* && "$DEPLOY_CASE" == migration-* ]]; then exit 1; fi ;;
  fetch|cat-file|merge-base|status|ls-files|clean) ;;
  *) exit 88 ;;
esac
STUB

cat > "$fixture/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  compose)
    shift
    [[ "$1" == -p && "$2" == model-connector ]]
    shift 2
    [[ "$1" == -f && "$2" == docker-compose.yml &&
      "$3" == -f && "$4" == docker-compose.codex.yml ]]
    shift 4
    override=''
    if [[ "$1" == -f ]]; then
      override="$2"
      [[ "$override" == */candidate.json || "$override" == */recovery.json ]]
      [[ -f "$override" ]]
      shift 2
    fi
    if [[ "$*" == 'config --services' ]]; then
      release="$(cat "$FIXTURE/checkout")"
      if [[ "$release" == "$PREDECESSOR" && "$override" != */recovery.json ]]; then
        [[ -z "$override" ]]
      else
        [[ -n "$override" ]]
      fi
    fi
    case " $* " in
      *' config --services '*) printf 'model-connector\ncodex-sidecar\n' ;;
      *' up '*)
        [[ " $* " == *' --pull never '* ]]
        if [[ "$override" == *recovery.json ]]; then
          echo recovery-up >> "$FIXTURE/calls"
          [[ "$DEPLOY_CASE" != rollback-error ]] || exit 3
          echo previous > "$FIXTURE/live"
        else
          echo candidate-up >> "$FIXTURE/calls"
          echo candidate > "$FIXTURE/live"
        fi ;;
      *) exit 89 ;;
    esac ;;
  inspect)
    case "$(cat "$FIXTURE/live"):${!#}" in
      previous:*sidecar) echo "$PRIOR_SIDECAR" ;;
      previous:*) echo "$PRIOR_APP" ;;
      candidate:*sidecar) echo "$NEW_SIDECAR" ;;
      candidate:*)
        if [[ "$DEPLOY_CASE" == wrong-image ]]; then echo "$PRIOR_APP"; else echo "$NEW_APP"; fi ;;
    esac ;;
  image)
    if [[ "$2" == tag ]]; then exit 0; fi
    case "${!#}" in
      model-connector-candidate:app) echo "$NEW_APP" ;;
      model-connector-candidate:sidecar) echo "$NEW_SIDECAR" ;;
      model-connector-recovery:app) echo "$PRIOR_APP" ;;
      model-connector-recovery:sidecar) echo "$PRIOR_SIDECAR" ;;
      *) exit 90 ;;
    esac ;;
  exec)
    if [[ " $* " == *' prisma migrate '* ]]; then
      live="$(cat "$FIXTURE/live")"
      echo "migration-${!#}-$live" >> "$FIXTURE/calls"
      case "$DEPLOY_CASE:$live" in
        migration-error:candidate|schema-status-candidate:candidate|schema-status-both:*) exit 3 ;;
      esac
    fi ;;
  *) exit 91 ;;
esac
STUB

cat > "$fixture/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$(cat "$FIXTURE/live")" in
  previous)
    sha="$PREDECESSOR"
    if [[ "$DEPLOY_CASE" == wrong-predecessor ]] && grep -qx recovery-up "$FIXTURE/calls"; then sha="$CANDIDATE"; fi ;;
  candidate)
    sha="$CANDIDATE"
    case "$DEPLOY_CASE" in
      wrong-sha|rollback-error|wrong-predecessor) sha="$PREDECESSOR" ;;
      missing-sha) printf '{"status":"ok","build":{"sha":null}}\n200'; exit ;;
      duplicate-sha) printf '{"status":"ok","build":{"sha":"%s","sha":"%s"}}\n200' "$PREDECESSOR" "$CANDIDATE"; exit ;;
    esac ;;
esac
printf '{"status":"ok","build":{"sha":"%s"}}\n200' "$sha"
STUB
chmod 700 "$fixture/bin/"*

# Replace only external command and sandbox paths and neutralize retry delays.
sed -e "s|^readonly STATE_ROOT=.*|readonly STATE_ROOT='$fixture/state'|" \
  -e "s|^readonly ENV_ROOT=.*|readonly ENV_ROOT='$fixture/env'|" \
  -e "s|^readonly GIT=.*|readonly GIT='$fixture/bin/git'|" \
  -e "s|^readonly DOCKER=.*|readonly DOCKER='$fixture/bin/docker'|" \
  -e "s|^readonly CURL=.*|readonly CURL='$fixture/bin/curl'|" \
  -e "s/== 'root'/== '$(id -un)'/" \
  -e 's/"$EUID" -eq 0/"$EUID" -eq '"$(id -u)"'/' \
  -e "s|install -m 0600 -o root -g root|install -m 0600|" \
  -e "/^main \"\\\$@\"/i sleep() { :; }" \
  "$root/deploy/arcanada-compose-broker.sh" > "$fixture/broker"

run_case() {
  local scenario="$1" expected="$2" marker="$3" rc=0
  export DEPLOY_CASE="$scenario"
  printf '%s\n' "$scenario" > "$fixture/scenario"
  rm -rf -- "$state"
  : > "$fixture/calls"
  rm -f -- "$fixture/tip"
  echo "$PREDECESSOR" > "$fixture/checkout"
  echo previous > "$fixture/live"
  printf '%s\n' predecessor-env > "$checkout/.env"
  chmod 600 "$checkout/.env"
  if [[ "$scenario" == migration-error || "$scenario" == migration-pass ]]; then
    mkdir -m 700 "$state"
    printf '%s %s\n' "$PREDECESSOR" "$CANDIDATE" > "$state/migration-approved"
    chmod 600 "$state/migration-approved"
  fi
  bash "$fixture/broker" model-connector deploy-current "$CANDIDATE" > "$fixture/output" 2>&1 || rc=$?
  if [[ "$rc" != "$expected" ]] || ! grep -Fq "$marker" "$fixture/output"; then
    echo "FAIL $scenario (exit $rc)" >&2
    cat "$fixture/output" >&2
    exit 1
  fi
  echo "PASS $scenario"
}

assert_no_call() {
  local forbidden="$1" rc=0
  grep -qx -- "$forbidden" "$fixture/calls" || rc=$?
  if [[ "$rc" != 1 ]]; then
    echo "FAIL expected no $forbidden call (trace query exit $rc)" >&2
    exit 1
  fi
}

run_case pass 0 "MC_DEPLOY_VERIFIED sha=$CANDIDATE"
[[ "$(head -n 4 "$fixture/calls")" == $'tip-first\nbuild\ntip-final\ncandidate-up' ]]
[[ ! -e "$state/pending" ]]

for phase in early late; do
  run_case "$phase-stale" 0 'MC_DEPLOY_SUPERSEDED'
  assert_no_call candidate-up
  [[ "$(cat "$fixture/checkout")" == "$PREDECESSOR" && ! -e "$state/pending" ]]
  run_case "$phase-error" 1 'cannot verify live main'
  assert_no_call candidate-up
  run_case "$phase-invalid" 1 'cannot verify live main'
  assert_no_call candidate-up
done

run_case build-error 1 'serving containers unchanged'
assert_no_call candidate-up
[[ "$(cat "$checkout/.env")" == predecessor-env ]]

for scenario in wrong-image wrong-sha missing-sha duplicate-sha; do
  run_case "$scenario" 1 "MC_DEPLOY_ROLLBACK_VERIFIED sha=$PREDECESSOR"
  [[ "$(cat "$checkout/.env")" == predecessor-env && ! -e "$state/pending" ]]
done

for scenario in rollback-error wrong-predecessor; do
  run_case "$scenario" 1 'recovery unverified'
  [[ -f "$state/pending/identity" ]]
  if bash "$fixture/broker" model-connector deploy-current "$CANDIDATE" > "$fixture/fence" 2>&1; then
    echo 'FAIL pending recovery allowed deployment' >&2
    exit 1
  fi
  grep -Fq 'Model Connector recovery pending' "$fixture/fence"
done

run_case rollback-error 1 'recovery unverified'
if SUDO_UID=1000 SUDO_USER=fixture bash "$fixture/broker" model-connector recover-current > "$fixture/operator" 2>&1; then
  echo 'FAIL the runner started direct-root recovery' >&2
  exit 1
fi
grep -Fq 'recover-current requires direct root' "$fixture/operator"
DEPLOY_CASE=pass env -u SUDO_UID -u SUDO_USER bash "$fixture/broker" model-connector recover-current > "$fixture/operator" 2>&1
grep -Fq "MC_DEPLOY_ROLLBACK_VERIFIED sha=$PREDECESSOR" "$fixture/operator"
[[ ! -e "$state/pending" ]]
echo 'PASS direct-root retry of a failed rollback'

run_case schema-status-candidate 1 "MC_DEPLOY_ROLLBACK_VERIFIED sha=$PREDECESSOR"
grep -qx migration-status-candidate "$fixture/calls"
grep -qx recovery-up "$fixture/calls"
grep -qx migration-status-previous "$fixture/calls"
[[ ! -e "$state/pending" ]]

run_case schema-status-both 1 'recovery unverified'
grep -qx migration-status-candidate "$fixture/calls"
grep -qx recovery-up "$fixture/calls"
grep -qx migration-status-previous "$fixture/calls"
[[ -f "$state/pending/identity" ]]
if grep -Fq 'MC_DEPLOY_ROLLBACK_VERIFIED' "$fixture/output"; then
  echo 'FAIL unresolved predecessor schema reported as verified' >&2
  exit 1
fi
if bash "$fixture/broker" model-connector deploy-current "$CANDIDATE" > "$fixture/fence" 2>&1; then
  echo 'FAIL unresolved predecessor schema allowed deployment' >&2
  exit 1
fi
grep -Fq 'Model Connector recovery pending' "$fixture/fence"

run_case migration-unapproved 1 'migration requires exact predecessor'
assert_no_call candidate-up
run_case migration-pass 0 "MC_DEPLOY_VERIFIED sha=$CANDIDATE"
grep -qx migration-deploy-candidate "$fixture/calls"
run_case migration-error 1 'schema and recovery require operator verification'
[[ -f "$state/pending/schema-uncertain" ]]
assert_no_call recovery-up

for action in sync build up run-deploy; do
  if bash "$fixture/broker" model-connector "$action" > "$fixture/legacy" 2>&1; then
    echo "FAIL unguarded $action" >&2
    exit 1
  fi
  grep -Fq 'requires deploy-current' "$fixture/legacy"
done
echo 'PASS legacy deploy bypasses refused'
