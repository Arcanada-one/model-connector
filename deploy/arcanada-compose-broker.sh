#!/usr/bin/env bash
# SEC-0028 — narrow root broker for compose-based deploys.
#
# Why this exists: the `arcana-prod` runner account was in the host `docker`
# group, which is root-equivalent, on the same host as the Control Arcana root
# deploy broker. The Control installer refuses to install its reviewed bundle
# while that is true, so no Control release can ship. Removing the group first
# requires every job that relied on it to have another way to deploy.
#
# The threat this actually closes: a broker that builds or runs compose content
# supplied by the runner grants the runner root, which relocates the problem
# rather than solving it. So the runner supplies NO content here. It names a
# service from a fixed allowlist and a commit SHA, and the broker refuses any
# SHA that is not already reachable from origin/main. Landing code on main is a
# reviewed path; that is the boundary being relied on, and it is stated so it
# can be argued with.
#
# The second thing it closes: container environment is code. A service whose
# env file the runner can write is a service whose container the runner
# controls, which is the same escalation wearing a smaller hat. Services listed
# in ENVFILE take their environment from a root-owned file, re-installed into
# the checkout as `.env` on every sync, mode 0600 root:root.
#
# Every value the deploy depends on — the checked-out tree, BUILD_SHA, the
# image digest a post-deploy check compares against — is derived by the broker
# from its own checkout, never accepted from the caller. A runner that could
# name the digest its deploy is verified against could pass verification while
# running something else.
#
# The one thing a caller may hand over is a fetch credential for a private
# repository, read from stdin and never from argv (argv is world-readable in
# /proc). It authenticates the fetch; it cannot redirect it, because the
# repository URL is compiled in. This is deliberately preferred over a
# long-lived deploy key on the host: the org disables deploy keys, and a
# job-scoped token that expires beats a file that does not.
set -euo pipefail
IFS=$'\n\t'
# External utility lookup is part of the privileged caller contract. A caller
# may not substitute its own stat/install/hash utilities through PATH.
readonly PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
readonly STATE_ROOT=/var/lib/arcanada-deploy
readonly ENV_ROOT=/etc/arcanada/deploy-env
readonly GIT=/usr/bin/git
readonly DOCKER=/usr/bin/docker
readonly CURL=/usr/bin/curl
readonly PNPM=/usr/bin/pnpm
readonly NODE=/usr/bin/node
readonly MUNERAL_HEALTH_URL='http://127.0.0.1:3500/health'
readonly KC_SHARED_HEALTH_URL='http://127.0.0.1:8310/health'
readonly KC_PROJECT_HEALTH_URL='http://127.0.0.1:8311/health'
# KCP-0033: an explicit, reviewed pair set. OLD stays valid so an upgrade can roll back; NEW carries the
# project write adapter and the Auth introspection retry + positive cache (Scrutator cc1e9828, KCP-0017); OLD is the previous pair member 16a4061f. KC_IMAGE_REF/KC_IMAGE_ID are the pair selected for the
# current operation (from the rendered Compose image, or from the running container for status).
readonly KC_OLD_IMAGE_ID='sha256:ae4a4768ce83f34b3dc7c5b1620f836b8eafef86e32687b43a5c6a4eaa0c0c85'
readonly KC_OLD_IMAGE_REF='scrutator-deploy:16a4061f0493fef5fc159e252cd793185ec2283c'
readonly KC_NEW_IMAGE_ID='sha256:9adb3252b20ddd5508f42fcb56fc2c28512b047d192cb545e40f31a5869e3b26'
readonly KC_NEW_IMAGE_REF='scrutator-deploy:cc1e9828a89444c752faefec8fa39236d181465d'
KC_IMAGE_ID="$KC_NEW_IMAGE_ID"
KC_IMAGE_REF="$KC_NEW_IMAGE_REF"
readonly KC_CONTAINER='knowledge-contract-scrutator-scrutator-1'
readonly KC_READINESS_TIMEOUT=90
readonly KC_READINESS_POLL_SECONDS=2
readonly KC_INSPECT_TIMEOUT=3
readonly KC_LOG_TIMEOUT=8
readonly KC_DIAGNOSTIC_ROOT=/root/kcp17-readiness
# Content-addressed root helper; no runner-owned import or path override.
# shellcheck disable=SC2034 # Root installer consumes the broker's sudoers pin.
readonly BILLING_SUDOERS_SHA=7c4294971e2c45e3e4a802010f730deea1e04c1912bd1911b0643c5e1b5c4d42
readonly PRIME_TRANSACTION_SHA=cd830c6c69c8d019cd97014f3031fdb40a7f06e16698efb3d643a5472bca2aee
readonly MIGRATE_RELAY_SHA=8c4d08996e88dee178f8e48e194585936a1e01edc887987f3c4b42d44b058b6b
readonly BILLING_TRANSACTION_SHA=b2e93bfc4b371323a2eb460e1751b77d8aeb80a3fc6675e6bc995fa718dc11c3

# ---------------------------------------------------------------------------
# Service table. Edit here, re-install, never parameterise.
# ---------------------------------------------------------------------------
#
# SEC-0063 (2026-08-18): the copy of this script on arcana-agents carries a
# DIFFERENT service table, and that is deliberate — not drift to reconcile. A
# service belongs in the table of the host whose containers and volumes it
# actually has. Registering a service on a host it does not run on would let a
# deploy landing there build a SECOND, EMPTY stack and report success.
#
# Related trap: the runners arcana-prod-replacement / arcana-prod-ci-replacement
# live on arcana-agents but still advertise the label "arcana-prod" from an old
# outage stand-in, so a job targeting that label may land on either machine.
# This host also advertises "arcana-prod-host", which resolves to exactly one
# machine; deploys that must be deterministic should target that.
declare -rA REPOS=(
  [prime]='https://github.com/Arcanada-one/vocatlas-factory.git'
  [model-connector]='https://github.com/Arcanada-one/model-connector.git'
  [muneral]='https://github.com/Arcanada-one/muneral.git'
  [opsbot]='https://github.com/Arcanada-one/opsbot.git'
  [transcribator-api]='https://github.com/Arcanada-one/transcribator-api.git'
  [legal-arcana]='https://github.com/Arcanada-one/legal-arcana.git'
  # SEC-0063: the INFRA-0376 consumer inventory classified this service
  # `migrate-broker` on 2026-07-30 and the conversion was then missed when
  # that task closed. Its deploy has failed at `permission denied ...
  # /var/run/docker.sock` on every push to main since the group was retired
  # — loudly, which is why nothing silently rotted. The repository is
  # PUBLIC, so it deliberately gets no AUTH row: cmd_sync would then demand
  # a credential on stdin and die on the empty read.
  [arcanada-assistant]='https://github.com/Arcanada-one/arcanada-assistant.git'
  # INFRA-0417: verdicus-api deployed by having the RUNNER hold the docker
  # group and run `docker compose` itself. SEC-0028 retired that group on
  # 2026-08-12 and the deploy has failed on every push to main since, with
  # `permission denied ... /var/run/docker.sock` — the container has been
  # serving a 12 August image while main moved on. Converting it to the broker
  # is what actually fixes that; moving it to another machine only relocates a
  # deploy that does not work.
  [verdicus]='https://github.com/Arcanada-one/verdicus.git'
  # The STT helper ships from the model-connector repository but is a stack of
  # its own — see the COMPOSE table.
  [stt-whisper]='https://github.com/Arcanada-one/model-connector.git'
  # INFRA-0417: langfuse's own deploy.sh refuses to run without a broker row
  # — it checks that the runner is NOT in the docker group and tells the
  # caller to register here instead. The stack moved to arcana-prd with its
  # 3.5 GB of ClickHouse volumes, so it needs the row to deploy at all.
  [langfuse-deploy]='https://github.com/Arcanada-one/langfuse-deploy.git'
  # A2-102: Argana's grounded-answer path authenticates to Scrutator as the
  # `muneral-kb-sync` M2M client -- Scrutator's verifier pins three admitted
  # client ids as Literal types and refuses any other BEFORE it consults
  # namespace grants, so there is no second identity to use. systemd hands that
  # secret out of /etc/muneral-kb-sync/ on arcana-prd (root, 0600), and that
  # directory does not exist on arcana-devs. The service therefore runs on the
  # host that holds the credential, which is why the row is in THIS host's
  # table and nowhere else (SEC-0063).
  #
  # What argana deliberately does NOT get: no REGISTRY_AUTH row -- its compose
  # file says `build: .`, so it builds from the checkout and never pulls a
  # private image, and a deploy row must not silently also grant the ability to
  # place a registry credential on the host. No SCRIPT row -- the workflow
  # drives build/up/freshness itself rather than running a script from the
  # checkout as root. No MIGRATE, IMAGE, VERIFY or SMOKE row: the service has no
  # schema, no pre-built image and no post-deploy script.
  [argana]='https://github.com/Arcanada-one/argana.git'
  # KCP-0005: the private health-stub API runs only on this host behind nginx.
  [contract-place-api]='https://github.com/Arcanada-one/contract-place-api.git'
  # KCP-0017: separate project checkout and Compose identity, never the shared
  # Scrutator checkout or its transaction.
  [knowledge-contract-scrutator]='https://github.com/Arcanada-one/contract-place-api.git'
  # KB-CONS-02: dedicated private Scrutator instance for the kc-corpus namespace. The repository is PUBLIC,
  # so there is deliberately no AUTH row. Its image is built from this checkout (BUILD_SHA = deployed revision).
  [kc-corpus-scrutator]='https://github.com/Arcanada-one/scrutator.git'
  # Muneral cc96570a: the observability stack (Grafana/Loki/Tempo/Mimir) has
  # been running on arcana-prd since INFRA-0417 (project `observability-stack`,
  # named volumes obs_*), but its deploy job still SSHed to the decommissioned
  # arcana-agents. The repository is PRIVATE, hence the AUTH row below.
  [observability-stack]='https://github.com/Arcanada-one/observability-stack.git'
  # COL #8452 / SEC-0028: Collective agent-mailbox on arcana-prd. Live stack is
  # project=agent-mailbox (container agent-mailbox, compose historically under
  # /srv/agent-mailbox). Broker checkout is the standard STATE_ROOT path; PROJECT
  # pin adopts the running stack and its named volume. Private repo → AUTH row.
  [agent-mailbox]='https://github.com/Arcanada-one/agent-mailbox.git'
  # Private repository (AUTH row). Pre-built private GHCR image, like verdicus.
  [talomnia-backend]='https://github.com/Arcanada-one/talomnia-backend.git'
  # Pages Arcana (PA-08): public repository (deliberately no AUTH row); builds
  # locally with BUILD_SHA and binds dual loopback origins (3810 API, 3811 renderer).
  [pages-arcana]='https://github.com/Arcanada-one/pages-arcana.git'
  # Custodium Arcana production MCP gateway (custodium.arcanada.ai, Pax-Arcana 9fedaec5 M2): public repository,
  # deliberately no AUTH and no ENVFILE row. It reads digest-only tokens and a default-deny policy from root-owned
  # files bind-mounted read-only by its compose file; it builds locally with BUILD_SHA and binds 127.0.0.1:8796.
  [custodium-arcana]='https://github.com/Arcanada-one/custodium-arcana.git'
)
declare -rA COMPOSE=(
  # INFRA-0417: model-connector's OWN stack, not the whisper side-stack. The
  # two were conflated: this row pointed at deploy/stt-whisper, so the broker
  # could bring up the STT helper but never the connector itself. They are
  # separate stacks with separate environments and separate lifecycles, so
  # stt-whisper is now its own service row below.
  [model-connector]='docker-compose.yml'
  [stt-whisper]='deploy/stt-whisper/docker-compose.yml'
  [muneral]='docker-compose.prod.yml'
  [opsbot]='docker-compose.prod.yml'
  [transcribator-api]='docker-compose.prod.yml'
  [legal-arcana]='docker-compose.yml'
  [arcanada-assistant]='docker-compose.yml'
  [verdicus]='docker-compose.prod.yml'
  [langfuse-deploy]='docker-compose.yml'
  [argana]='docker-compose.yml'
  [contract-place-api]='docker-compose.yml'
  [document-conversion]='docker-compose.arcanada.yml'
  [knowledge-contract-scrutator]='deploy/knowledge-contract-scrutator/compose.yml'
  [kc-corpus-scrutator]='instances/kc-corpus/docker-compose.yml'
  [observability-stack]='docker-compose.yml'
  [agent-mailbox]='docker-compose.yml'
  [talomnia-backend]='docker-compose.prod.yml'
  [pages-arcana]='docker-compose.prod.yml'
  [custodium-arcana]='docker-compose.prod.yml'
)
# Private repositories whose fetch needs a credential on stdin.
declare -rA AUTH=(
  [prime]='github-token'
  [opsbot]='github-token'
  [transcribator-api]='github-token'
  [legal-arcana]='github-token'
  [verdicus]='github-token'
  [langfuse-deploy]='github-token'
  # Measured 2026-09-23: `gh api repos/Arcanada-one/argana --jq .private` is
  # `true`. Without this row cmd_sync clones anonymously and dies at
  # `Repository not found`, which reads like a typo in the URL rather than a
  # missing credential -- the same shape of error that hid arcanada-assistant's
  # opposite case, where a PUBLIC repo with an AUTH row would block on an empty
  # stdin read.
  [argana]='github-token'
  [contract-place-api]='github-token'
  [knowledge-contract-scrutator]='github-token'
  [observability-stack]='github-token'
  [agent-mailbox]='github-token'
  [talomnia-backend]='github-token'
)
# Pin the compose project name. Unset means Compose derives it from the
# checkout directory, which is what the whisper stack has always done —
# naming it retroactively would orphan its containers.
declare -rA PROJECT=(
  [muneral]='muneral'
  [opsbot]='opsbot'
  [transcribator-api]='transcribator-api'
  [legal-arcana]='legal-arcana'
  # Pinned to the name the ALREADY-RUNNING stack carries
  # (com.docker.compose.project=arcanada-assistant). Compose namespaces a
  # named volume as <project>_<volume>, so a project name that did not match
  # would not adopt arcanada-assistant_postgres-data — it would create an
  # empty volume beside it, start a second stack that fights for the same
  # published ports, and serve an empty database. The basename of the broker
  # checkout happens to derive the same name; this pin is here so that
  # coincidence is not what the database depends on.
  [arcanada-assistant]='arcanada-assistant'
  # The running stack carries com.docker.compose.project=verdicus-api, but the
  # broker's checkout directory is named after the REPOSITORY (`verdicus`), so
  # the derived name would differ by those four characters. Compose would then
  # treat the existing container as none of its business, start a second one
  # beside it, and both would fight for 127.0.0.1:3301 — one of them losing
  # silently. Pinned, so the identity does not depend on a directory name.
  [verdicus]='verdicus-api'
  # Pinned to the names the ALREADY-RUNNING stacks carry, so a move adopts the
  # existing containers and named volumes instead of starting empty ones beside
  # them. model-connector's volumes hold 864 MB of provider auth state.
  [model-connector]='model-connector'
  [stt-whisper]='stt-whisper'
  # The running stack carries com.docker.compose.project=langfuse-deploy and
  # owns named volumes under that prefix (clickhouse-data is 2.6 GB). A
  # derived name would create empty volumes beside them.
  [langfuse-deploy]='langfuse-deploy'
  # Unlike every pin above, this one adopts nothing: Argana has never run as a
  # container (today it is a bare uvicorn process on arcana-devs), so there is
  # no existing stack or named volume to match. It is pinned because
  # CONTAINER[argana] below is `argana-argana-1`, which is
  # <project>-<service>-1 -- the freshness check inspects a name that only
  # exists if the project is `argana`. The basename of the broker checkout
  # derives the same name; the pin is what stops the check from depending on
  # that coincidence, exactly as for arcanada-assistant.
  [argana]='argana'
  # A new stack with no existing containers or volumes to adopt.
  [contract-place-api]='contract-place-api'
  [knowledge-contract-scrutator]='knowledge-contract-scrutator'
  [kc-corpus-scrutator]='kc-corpus-scrutator'
  # Pinned to the name the ALREADY-RUNNING stack carries
  # (com.docker.compose.project=observability-stack, measured 2026-09-30). Its
  # named volumes are fixed by `name:` (obs_*), so they would be adopted either
  # way; the pin keeps the container identity from depending on a directory name.
  [observability-stack]='observability-stack'
  # Live container labels: com.docker.compose.project=agent-mailbox (measured).
  [agent-mailbox]='agent-mailbox'
  [talomnia-backend]='talomnia-backend'
  [pages-arcana]='pages-arcana'
  [custodium-arcana]='custodium-arcana'
)
# Root-owned environment file. A bare name resolves under ENV_ROOT; an absolute
# path is used as given, so a service whose env is already root-owned somewhere
# operators maintain is referenced rather than copied — a duplicated secret file
# that silently drifts is worse than an unusual path.
declare -rA ENVFILE=(
  [muneral]='muneral.env'
  [opsbot]='opsbot.env'
  [transcribator-api]='/opt/transcribator/.env'
  [legal-arcana]='legal-arcana.env'
  [arcanada-assistant]='arcanada-assistant.env'
  [verdicus]='verdicus.env'
  # Operator-maintained, already root-owned where it lives.
  [langfuse-deploy]='/etc/langfuse-deploy/.env'
  [model-connector]='model-connector.env'
  # Conversion-only API. The root-owned file holds
  # only the reviewed allowlist (API_KEYS, JWT_SECRET, MONGODB_URI/DATABASE, CORS_ORIGINS, rate limits);
  # payment, wallet, mail, AWS, OAuth and Telegram variables are never placed in it.
  [document-conversion]='managed'
  # INFRA-0417: the stt-whisper stack had no managed environment at all — its
  # bind address was a literal machine IP written into the compose file. The
  # address is now ${STT_BIND_IP}, which has to come from somewhere root-owned.
  [stt-whisper]='stt-whisper.env'
  # A2-102: this file is load-bearing twice over. argana's compose file reads it
  # with `env_file: .env`, AND interpolates its two host bind-mount paths from
  # it (`${ARGANA_CLIENT_SECRET_HOST_PATH:-...}` for the Scrutator client
  # secret, `${ARGANA_KC2_HOST_ROOT:-...}` for the pinned KC2 checkout). Because
  # the broker installs a root-owned file as that `.env`, the runner can neither
  # set the container's environment nor redirect which host path the client
  # secret is mounted FROM. A runner-writable env file here would be a runner
  # that can mount any file it likes into a container it can then read.
  [argana]='argana.env'
  # Holds TAILSCALE_IP + GRAFANA_ADMIN_PASSWORD (+ GRAFANA_OIDC_CLIENT_SECRET).
  # Operator-maintained under ENV_ROOT, root 0600; never carried in the repo.
  [observability-stack]='observability-stack.env'
  [knowledge-contract-scrutator]='knowledge-contract-scrutator.env'
  # KB-CONS-02: root-owned, names only SCRUTATOR_DATABASE_URL and SCRUTATOR_FEEDER_TOKEN; installed as .env
  # beside the compose file on every sync.
  [kc-corpus-scrutator]='kc-corpus-scrutator.env'
  # Operator-maintained root env already on host (also mirrored historically at
  # /srv/agent-mailbox/.env). Absolute path — do not duplicate secrets.
  [agent-mailbox]='/etc/arcanada/deploy-env/agent-mailbox.env'
  # Root-owned, installed by the operator; the host port is chosen at installation.
  [talomnia-backend]='talomnia-backend.env'
  # Root-owned under ENV_ROOT (0600); holds dual-origin URLs, Auth Arcana config,
  # PUBLIC_BETA_UPLOADS_ENABLED flag, and Cloudflare purge hook credentials.
  [pages-arcana]='pages-arcana.env'
)
# A release script inside the checkout that already encapsulates the whole
# deploy. Running it as root is the same trust boundary the broker already
# relies on everywhere else — its content is reachable from origin/main, and
# `docker compose build` executes that content as root regardless. What changes
# is that the runner no longer supplies the tree it runs from, nor the
# environment it runs with.
declare -rA SCRIPT=(
  [legal-arcana]='deploy/deploy.sh'
  # INFRA-0417: model-connector's deploy was a 40-line inline script inside an
  # `appleboy/ssh-action` step, targeting a host named by a SECRET. That is the
  # opposite of SEC-0063 — the target is invisible in the workflow, cannot be
  # reviewed, and cannot be moved without editing a secret. The script is now a
  # reviewable file in the repository and the host is chosen by a runner label.
  [model-connector]='deploy/deploy.sh'
)
# Schema-migration recipe run before `up`.
declare -rA MIGRATE=(
  [muneral]='pnpm-prisma'
  [transcribator-api]='compose-run-prisma'
)
# Services whose compose file interpolates BUILD_SHA. The broker supplies it
# from its own checkout HEAD.
declare -rA BUILDSHA=(
  [transcribator-api]='yes'
  # A2-260: muneral's docker-compose.prod.yml passes `MUNERAL_BUILD_SHA:
  # ${BUILD_SHA:-}` as a build arg so /health can name the commit its image was
  # built from (A2-255). `:-` means an unexported variable does not fail the
  # build — it resolves to empty, so production answered `build.sha: null` with
  # a reason. Measured 2026-09-24: `curl https://api.muneral.com/health` →
  # `"sha":null` while main was 3153927. A row here is the whole fix and it
  # grants nothing else: BUILDSHA is read in exactly ONE place (compose_env),
  # gains no verb, no argument, no other environment passthrough, and the value
  # is still derived from the broker's own checkout HEAD rather than accepted
  # from the caller. muneral already deploys through this host's table (REPOS,
  # COMPOSE, PROJECT, ENVFILE, MIGRATE, AGGREGATE_READBACK rows above), so this
  # admits it to no capability it did not already have.
  [muneral]='yes'
  # The build passes the broker-owned checkout HEAD into the image; /health reports it.
  [contract-place-api]='yes'
  [document-conversion]='yes'
  [kc-corpus-scrutator]='yes'
  [pages-arcana]='yes'
  [custodium-arcana]='yes'
)
# Services whose compose file interpolates IMAGE_TAG to select a PRE-BUILT
# image from a registry. The broker supplies it from its own checkout HEAD, so
# the deployed image is pinned to the commit that triggered the deploy rather
# than to a floating `latest`.
declare -rA IMAGETAG=(
  [verdicus]='yes'
  [talomnia-backend]='yes'
)
# Locally built image name for tag rotation and digest resolution.
declare -rA IMAGE=(
  [muneral]='muneral-api'
  [transcribator-api]='transcribator-api'
  # Registry image name; the tag is the checkout HEAD sha (IMAGE_TAG). `verify`
  # resolves its expected image id through this row.
  [talomnia-backend]='ghcr.io/arcanada-one/talomnia-backend'
)
# Services to force-recreate on rollback.
declare -rA ROLLBACK_SERVICES=(
  [muneral]='muneral-api'
  [transcribator-api]='redis api bot worker'
)
# Post-deploy verification script inside the checkout.
declare -rA VERIFY=(
  [muneral]='@broker:muneral'
  [transcribator-api]='scripts/post-deploy-verify.sh'
  [talomnia-backend]='scripts/broker-verify.sh'
)
# Single container to inspect for freshness / smoke checks.
declare -rA CONTAINER=(
  [opsbot]='opsbot'
  [arcanada-assistant]='arcanada-assistant-assistant-1'
  # <project>-<service>-1. The service half is `argana`, read from the
  # `services:` key of argana's own docker-compose.yml on PR #22
  # (arc2/a2-102-argana-secret-path-and-deploy); it declares no
  # `container_name`, so Compose derives the name rather than being told it.
  [argana]='argana-argana-1'
  [kc-corpus-scrutator]='kc-corpus-scrutator-scrutator-1'
  # <project>-<service>-1
  [talomnia-backend]='talomnia-backend-talomnia-backend-1'
  # Pinned container_name in docker-compose.prod.yml
  [pages-arcana]='pages-arcana'
  # Pinned container_name in docker-compose.prod.yml
  [custodium-arcana]='custodium-arcana'
)
declare -rA MAXAGE=(
  [opsbot]='300'
  # The assistant image builds a pnpm workspace and takes longer than opsbot;
  # 600s still fails a deploy that recreated nothing.
  [arcanada-assistant]='600'
  # `up` runs immediately after `build` in argana's deploy workflow, so on a
  # healthy deploy the container this measures is seconds old -- the allowance
  # is slack, not a budget. 600 still fails a deploy that recreated nothing,
  # which is the only thing this check is for.
  [argana]='600'
  [kc-corpus-scrutator]='600'
  [talomnia-backend]='600'
  [pages-arcana]='600'
  [custodium-arcana]='600'
)
# Fixed argv for the module-load smoke check. Compiled in, so the word
# splitting below is on a constant, not on caller input.
declare -rA SMOKE=(
  [opsbot]='node --check /app/dist/main.js'
)
# Container environment keys a caller may read back. Everything else in the
# container environment stays invisible, because most of it is secret.
declare -rA ENVKEYS=(
  [opsbot]='OPSBOT_HEARTBEAT_ENABLED'
)
# Fixed, aggregate-only production readback helpers. The caller can select only
# a service and this verb; SQL, connection material, argv and output shape stay
# inside the reviewed service checkout.
declare -rA AGGREGATE_READBACK=(
  [muneral]='apps/api/scripts/semantic-aggregate-readback.mjs'
)

die() { printf 'arcanada-compose-broker: %s\n' "$1" >&2; exit 1; }

validate_service() {
  local svc="$1"
  [[ "$svc" =~ ^[a-z][a-z0-9-]{0,39}$ ]] || die 'invalid service name'
  [[ -n "${REPOS[$svc]+set}" ]] || die "service not in allowlist: $svc"
  printf '%s' "$svc"
}
validate_sha() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die 'release sha must be 40 lowercase hex'
  printf '%s' "$1"
}
checkout_dir() {
  local name="$1"
  if [[ "$name" == document-conversion ]]; then name="${conversion_stem:?}"; fi
  printf '%s/%s' "$STATE_ROOT" "$name"
}
head_sha() { "$GIT" -C "$(checkout_dir "$1")" rev-parse HEAD; }

env_path() {
  local svc="$1"
  local v="${ENVFILE[$svc]}"
  if [[ "$svc" == document-conversion ]]; then v="${conversion_stem:?}.env"; fi
  if [[ "$v" == /* ]]; then printf '%s' "$v"; else printf '%s/%s' "$ENV_ROOT" "$v"; fi
}

# Build the compose argv for a service. Kept in one place so every action runs
# against the same project and file; a divergence here would silently create a
# second stack alongside the live one. It writes a global rather than printing,
# because a `die` inside a command substitution or process substitution only
# kills the subshell — the caller would carry on with an empty argv and fail
# somewhere less honest.
COMPOSE_ARGV=()
set_compose_argv() {
  local svc="$1" file
  file="$(checkout_dir "$svc")/${COMPOSE[$svc]}"
  [[ -f "$file" && ! -L "$file" ]] || die 'compose file missing or not a regular file'
  if [[ "$svc" == document-conversion ]]; then
    COMPOSE_ARGV=(compose -p "${conversion_stem:?}" -f "$file")
  elif [[ -n "${PROJECT[$svc]+set}" ]]; then
    COMPOSE_ARGV=(compose -p "${PROJECT[$svc]}" -f "$file")
  else
    COMPOSE_ARGV=(compose -f "$file")
  fi
}

# BUILD_SHA and IMAGE_TAG are exported here and nowhere else, from the checkout
# the broker controls, so a caller cannot label an image with a commit it is
# not built from, nor point a deploy at an image it did not produce.
#
# The two are not the same case. BUILD_SHA labels an image this host BUILDS;
# IMAGE_TAG selects a pre-built image this host PULLS. For a pulled image the
# tag is the entire identity of what gets deployed — leaving it unset would
# resolve `${IMAGE_TAG:-latest}` to a floating tag, and the deploy would no
# longer be pinned to the commit that triggered it.
compose_env() {
  local svc="$1"
  if [[ -n "${BUILDSHA[$svc]+set}" ]]; then
    BUILD_SHA="$(head_sha "$svc")"
    export BUILD_SHA
  fi
  if [[ -n "${IMAGETAG[$svc]+set}" ]]; then
    IMAGE_TAG="$(head_sha "$svc")"
    export IMAGE_TAG
  fi
}

require_checkout() {
  [[ -d "$(checkout_dir "$1")/.git" ]] || die 'checkout missing — sync first'
}

ROOT_ENV_PATH=''
set_root_env_path() {
  local svc="$1" src
  [[ -n "${ENVFILE[$svc]+set}" ]] || return 0
  src="$(env_path "$svc")"
  [[ -f "$src" && ! -L "$src" ]] || die "root-owned env file missing: $src"
  [[ "$(stat -c '%U' -- "$src")" == 'root' ]] || die "env file is not root-owned: $src"
  ROOT_ENV_PATH="$src"
}

# The environment is installed BESIDE THE COMPOSE FILE, not in the root of the
# checkout. `docker compose -f <file>` resolves `.env` relative to that file, so
# for a service whose compose lives in a subdirectory the root copy would simply
# never be read: the stack would come up with whatever the image bakes in, and
# any `${VAR}` in the compose file would interpolate to empty.
#
# Every service that predates this used a compose file at the root, where the
# two locations coincide — so this is a no-op for them, and the reason the gap
# went unnoticed until a subdirectory stack (stt-whisper) needed a variable.
install_env() {
  local svc="$1" dir compose_file
  [[ -n "${ENVFILE[$svc]+set}" ]] || return 0
  dir="$(checkout_dir "$svc")"
  compose_file="$dir/${COMPOSE[$svc]}"
  set_root_env_path "$svc"
  install -m 0600 -o root -g root "$ROOT_ENV_PATH" "$(dirname -- "$compose_file")/.env"
}

# A credential for a private fetch arrives on stdin, is validated, and is
# passed to git through the environment. The environment of a root process is
# not readable by the runner; an argv is.
read_fetch_credential() {
  local tok=''
  read -r -t 10 tok </dev/stdin || true
  [[ -n "$tok" ]] || die 'this service needs a fetch credential on stdin'
  [[ "$tok" =~ ^[A-Za-z0-9_.-]{20,512}$ ]] || die 'malformed fetch credential'
  GIT_CONFIG_COUNT=1
  GIT_CONFIG_KEY_0='http.extraHeader'
  GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$tok" | base64 -w0)"
  export GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
}

# Tracked drift: any difference between the checkout and its HEAD in the index or the worktree, plus
# tracked paths whose changes git has been told to ignore (assume-unchanged / skip-worktree). Untracked files
# are not drift here; `clean` below owns them. Prints sanitized metadata only: path, status letters and a
# sha256 of the worktree bytes, never content.
# Returns 0 = exactly clean, 1 = drift measured, 2 = a query FAILED. A failed query is not a clean tree: every
# git answer is captured to a file and its exit code checked before it is parsed.
tracked_drift_report() {
  local dir="$1" svc="$2" n=0 entry xy path hash flag rc=0 i=0 q_status q_files
  local -a fields=()
  q_status="$(mktemp)" && q_files="$(mktemp)" || return 2
  "$GIT" -C "$dir" status --porcelain -z --untracked-files=no >"$q_status" 2>/dev/null || rc=2
  "$GIT" -C "$dir" ls-files -v -z >"$q_files" 2>/dev/null || rc=2
  if ((rc == 0)); then
    "$GIT" -C "$dir" diff --cached --quiet 2>/dev/null || rc=$?   # 1 = staged changes, anything else = query failure
    if ((rc == 1)); then
      printf 'BROKER_SYNC_DRIFT service=%s status=index sha256=unmeasured path=-\n' "$svc" >&2
      n=$((n + 1)); rc=0
    elif ((rc != 0)); then
      rc=2
    fi
  fi
  if ((rc != 0)); then rm -f -- "$q_status" "$q_files"; return 2; fi
  while IFS= read -r -d '' entry; do fields+=("$entry"); done <"$q_status"
  while ((i < ${#fields[@]})); do
    entry="${fields[$i]}"; xy="${entry:0:2}"; path="${entry:3}"
    # rename/copy records carry the origin path as a second NUL field
    if [[ "${xy:0:1}" == [RC] || "${xy:1:1}" == [RC] ]]; then i=$((i + 1)); fi
    i=$((i + 1))
    if [[ -f "$dir/$path" && ! -L "$dir/$path" ]]; then hash="$(sha256sum -- "$dir/$path" | cut -d' ' -f1)"
    else hash='absent-or-not-a-regular-file'; fi
    printf 'BROKER_SYNC_DRIFT service=%s status=%q sha256=%s path=%q\n' "$svc" "$xy" "$hash" "$path" >&2
    n=$((n + 1))
  done
  while IFS= read -r -d '' entry; do
    flag="${entry:0:1}"; path="${entry:2}"
    if [[ "$flag" == [a-z] || "$flag" == S ]]; then
      printf 'BROKER_SYNC_DRIFT service=%s status=hidden:%s sha256=unmeasured path=%q\n' "$svc" "$flag" "$path" >&2
      n=$((n + 1))
    fi
  done <"$q_files"
  rm -f -- "$q_status" "$q_files"
  ((n == 0)) || return 1
}

# Runs the report and turns its verdict into the sync decision. $3 names the phase for the message.
require_clean_tracked_state() {
  local dir="$1" svc="$2" phase="$3" rc=0
  tracked_drift_report "$dir" "$svc" || rc=$?
  case "$rc" in
    0) ;;
    1) printf 'BROKER_SYNC_REFUSED_DRIFT service=%s phase=%s: tracked files differ from HEAD; bytes preserved, nothing changed\n' "$svc" "$phase" >&2
       exit 1 ;;
    *) printf 'BROKER_SYNC_REFUSED_QUERY service=%s phase=%s: a git state query failed; a failed query is not a clean tree; nothing changed\n' "$svc" "$phase" >&2
       exit 1 ;;
  esac
}

# Fetch main, then refuse anything not already an ancestor of origin/main.
# A SHA that only exists on a branch, or was force-pushed away, must not deploy.
#
# The checkout is custody, not scratch: a tracked file that differs from HEAD is somebody's bytes. Sync
# REFUSES such drift before it touches anything (no checkout, no clean, no env install), leaves the bytes where
# they are, and fails the deploy loudly. It never discards a tracked edit; clearing one is a separate, reviewed,
# per-path action. After the checkout the exact commit and a fully clean tracked state are verified before
# BROKER_SYNC_PASS is printed.
cmd_sync() {
  local svc="$1" sha="$2" freshness="${3:-}" dir
  local -a git_transport=("$GIT")
  local origin
  if [[ "$svc" == document-conversion ]]; then
    git_transport=(conversion_git)
    origin="${conversion_origin:?}"
  else
    origin="${REPOS[$svc]}"
  fi
  dir="$(checkout_dir "$svc")"
  [[ -z "${AUTH[$svc]+set}" ]] || read_fetch_credential
  if [[ ! -d "$dir/.git" ]]; then
    install -d -m 0755 -o root -g root "$STATE_ROOT"
    "${git_transport[@]}" clone --quiet "$origin" "$dir"
  fi
  require_clean_tracked_state "$dir" "$svc" before-checkout
  if [[ "$svc" == document-conversion && "$freshness" == current ]]; then
    # Use the compiled origin and a fresh ref for this transaction.
    "${git_transport[@]}" -C "$dir" fetch --quiet --no-tags \
      "$origin" '+refs/heads/main:refs/remotes/origin/main'
    [[ "$("$GIT" -C "$dir" rev-parse --verify refs/remotes/origin/main)" == "$sha" ]] ||
      die 'refusing: requested commit is no longer the main tip'
  else
    "${git_transport[@]}" -C "$dir" fetch --quiet origin main
  fi
  sync_verified_checkout "$svc" "$sha" "$dir"
}

sync_verified_checkout() {
  local svc="$1" sha="$2" dir="$3"
  "$GIT" -C "$dir" cat-file -e "${sha}^{commit}" 2>/dev/null || die 'sha not found after fetch'
  "$GIT" -C "$dir" merge-base --is-ancestor "$sha" origin/main ||
    die 'refusing: sha is not reachable from origin/main'
  "$GIT" -C "$dir" checkout --quiet --detach "$sha" || return 1
  # node_modules is survivable build state, not repo content: wiping it turns
  # every deploy into a cold install. Everything else untracked goes.
  "$GIT" -C "$dir" clean -qxdff -e node_modules || return 1
  install_env "$svc" || return 1
  [[ "$(head_sha "$svc")" == "$sha" ]] || die 'BROKER_SYNC_FAILED_VERIFY: HEAD is not the requested sha'
  require_clean_tracked_state "$dir" "$svc" after-checkout
  printf 'BROKER_SYNC_PASS service=%s sha=%s\n' "$svc" "$(head_sha "$svc")"
}

cmd_pull()  { require_checkout "$1"; compose_env "$1"; set_compose_argv "$1"; "$DOCKER" "${COMPOSE_ARGV[@]}" pull; }
cmd_build() {
  require_checkout "$1"
  # Muneral's build replaces :latest. Preserve the image actually serving the
  # fixed Compose service first; cmd_tag_rotate refuses a missing or stale tag.
  [[ "$1" != 'muneral' ]] || cmd_tag_rotate "$1"
  compose_env "$1"; set_compose_argv "$1"
  [[ "$1" != kc-corpus-scrutator ]] || kcc_config_contract
  "$DOCKER" "${COMPOSE_ARGV[@]}" build
}
cmd_up() {
  local svc="$1"
  shift
  require_checkout "$svc"; compose_env "$svc"; set_compose_argv "$svc"
  [[ "$svc" != kc-corpus-scrutator ]] || kcc_config_contract
  "$DOCKER" "${COMPOSE_ARGV[@]}" up -d "$@"
}

# The operator binds the private source through a root-owned data file. The
# repository basename retains the existing checkout, environment and Compose names.
conversion_load_source() {
  local file="$ENV_ROOT/document-conversion.source" origin
  [[ -d "$ENV_ROOT" && ! -L "$ENV_ROOT" &&
    "$(stat -c '%u:%a' "$ENV_ROOT")" == 0:700 ]] || die 'unsafe conversion configuration directory'
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%a' "$file")" == 0:600 ]] ||
    die 'conversion source configuration missing or unsafe'
  origin="$(<"$file")"
  [[ "$origin" =~ ^https://github\.com/Arcanada-one/([a-z][a-z0-9-]{0,39})(\.git)?$ ]] ||
    die 'invalid conversion source'
  conversion_stem="${BASH_REMATCH[1]}"
  [[ "$conversion_stem" != document-conversion && -z "${REPOS[$conversion_stem]+set}" ]] ||
    die 'conversion state would overlap an existing service'
  conversion_origin="$origin"
}

conversion_state_dir() {
  local state="$STATE_ROOT/.document-conversion"
  [[ -d "$STATE_ROOT" && ! -L "$STATE_ROOT" &&
    "$(stat -c '%u:%a' "$STATE_ROOT")" == 0:755 ]] || die 'unsafe deploy state root'
  if [[ ! -e "$state" && ! -L "$state" ]]; then
    mkdir -m 0700 "$state" || [[ -d "$state" ]] || die 'cannot create conversion deploy state'
  fi
  [[ -d "$state" && ! -L "$state" &&
    "$(stat -c '%u:%a' "$state")" == 0:700 ]] || die 'unsafe conversion deploy state'
  printf '%s\n' "$state"
}

conversion_enabled() {
  local file="$conversion_state/enabled"
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%a' "$file")" == 0:600 &&
    "$(<"$file")" == 1 ]]
}

conversion_root_operator() {
  [[ "$EUID" == 0 && "${SUDO_UID:-0}" == 0 && "${SUDO_USER:-root}" == root ]] ||
    die 'direct Root operation required'
}

conversion_read_token() {
  IFS= read -r -t 10 conversion_token || [[ -n "$conversion_token" ]] ||
    die 'conversion fetch credential required on stdin'
  [[ "$conversion_token" =~ ^[A-Za-z0-9_.-]{20,512}$ ]] || die 'malformed conversion fetch credential'
}

# Each Git transport gets a private, unlinked config descriptor, never the
# credential bytes in argv or an environment variable. Other children get no FD.
conversion_git() (
  local cfg fd header
  umask 077
  header="$(printf 'x-access-token:%s' "$conversion_token" | base64 -w0)" || return 1
  cfg="$(mktemp "$conversion_state/.git.XXXXXXXX")" || return 1
  trap 'rm -f -- "$cfg"' EXIT
  printf '[http "%s"]\n\textraHeader = Authorization: Basic %s\n' "$conversion_origin" "$header" >"$cfg" || return 1
  exec {fd}<"$cfg" || return 1
  rm -- "$cfg" || return 1
  trap - EXIT
  /usr/bin/env -i PATH="$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="/proc/self/fd/$fd" \
    GIT_TERMINAL_PROMPT=0 "$GIT" -c credential.helper= -c http.followRedirects=false \
    -c http.lowSpeedLimit=1 -c http.lowSpeedTime=15 "$@"
)

conversion_require_checkout_control() {
  local path mode
  for path in "$1" "$1/.git"; do
    [[ -d "$path" && ! -L "$path" && "$(stat -c '%u' -- "$path")" == 0 ]] ||
      die 'unsafe conversion checkout owner or path'
    mode="$(stat -c '%a' -- "$path")"
    (( (8#$mode & 8#022) == 0 )) || die 'writable conversion checkout'
  done
}

conversion_assert_main() {
  local sha="$1" observed
  observed="$(conversion_git ls-remote --exit-code "$conversion_origin" refs/heads/main)" ||
    die 'could not verify live conversion main'
  [[ "$observed" == "$sha"$'\t'refs/heads/main ]] || die 'conversion request no longer matches live main'
}

conversion_live_approval() {
  local expected_sha="$1" expected_attempt="$2" sha attempt expires image extra now
  local file="$conversion_state/approval"
  [[ -e "$file" || -L "$file" ]] || return 1
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%a' "$file")" == 0:600 ]] || return 2
  IFS=' ' read -r sha attempt expires image extra <"$file" || return 2
  [[ "$expires" =~ ^[1-9][0-9]{0,9}$ && "$image" =~ ^sha256:[0-9a-f]{64}$ && -z "$extra" ]] || return 2
  now="$(date +%s)" && [[ "$now" =~ ^[0-9]{1,10}$ ]] || return 2
  [[ "$sha" == "$expected_sha" && "$attempt" == "$expected_attempt" && "$now" -lt "$expires" ]] || return 1
  printf '%s %s\n' "$image" "$expires"
}

conversion_image_id() {
  "$DOCKER" image inspect "$conversion_stem-api:latest" --format '{{.Id}}'
}

conversion_running_image() {
  "$DOCKER" inspect --type container "$conversion_stem-api" --format '{{if .State.Running}}{{.Image}}{{end}}'
}

conversion_load_readiness_key() {
  local file="$ENV_ROOT/document-conversion.readiness"
  local -a key_lines
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%a' -- "$file")" == 0:600 ]] ||
    die 'conversion readiness credential missing or unsafe'
  mapfile -t -n 2 key_lines <"$file" || die 'cannot read conversion readiness credential'
  [[ "${#key_lines[@]}" == 1 && "${#key_lines[0]}" -le 512 &&
    "${key_lines[0]}" =~ ^[A-Za-z0-9._~+/-]+=*$ ]] || die 'invalid conversion readiness credential'
  conversion_readiness_key="${key_lines[0]}"
}

conversion_health_json() {
  local suffix="$1" response
  local -a request=(--disable --noproxy '*' --proto '=http' --no-location --fail --silent
    --connect-timeout 2 --max-time 3 --max-filesize 16384 --write-out '\n%{http_code}'
    "http://127.0.0.1:52001/api/v1/health${suffix}")
  # Validate raw bytes before shell capture, which discards NUL bytes, or jq,
  # which collapses duplicate object members.
  response="$(
    if [[ "$suffix" == /database ]]; then
      printf 'Authorization: Bearer %s\n' "$conversion_readiness_key" |
        "$CURL" "${request[@]}" --header @-
    else
      "$CURL" "${request[@]}"
    fi | /usr/bin/python3 -I -c '
import json
import sys

def unique_members(pairs):
    members = {}
    for key, value in pairs:
        if key in members:
            raise ValueError("duplicate member")
        members[key] = value
    return members

def reject_constant(_):
    raise ValueError("invalid JSON constant")

response = sys.stdin.buffer.read(16384 + len(b"\n200") + 1)
body, separator, code = response.rpartition(b"\n")
if not separator or code != b"200" or len(body) > 16384:
    sys.exit(1)
try:
    document = json.loads(body.decode("utf-8"), object_pairs_hook=unique_members,
                          parse_constant=reject_constant)
except (ValueError, RecursionError):
    sys.exit(1)
if not isinstance(document, dict):
    sys.exit(1)
sys.stdout.buffer.write(body)
'
  )" || return 1
  printf '%s' "$response"
}

conversion_served_sha() {
  conversion_health_json '' |
    /usr/bin/jq -ers 'select(length == 1) | .[0] | select(.status == "ok") |
      .commit | strings | select(test("\\A[0-9a-f]{40}\\z"))' 2>/dev/null
}

conversion_probe_mode() {
  local endpoint="$1" sha="$2"
  conversion_health_json "$endpoint" |
    /usr/bin/jq -ers --arg endpoint "$endpoint" --arg sha "$sha" '
      select(length == 1) | .[0] | select(.status == "ok") |
      select($endpoint == "/database" or (.check == "synthetic_conversion" and .pair == "markdown->markdown")) |
      if .commit == $sha then "marked" elif has("commit") | not then "unmarked" else empty end
    ' 2>/dev/null
}

conversion_release_mode() {
  local sha="$1" image="$2" conversion database
  [[ "$(conversion_running_image)" == "$image" && "$(conversion_served_sha)" == "$sha" ]] &&
    conversion="$(conversion_probe_mode /conversion "$sha")" &&
    database="$(conversion_probe_mode /database "$sha")" &&
    [[ "$conversion" == "$database" &&
       "$(conversion_served_sha)" == "$sha" && "$(conversion_running_image)" == "$image" ]] || return 1
  printf '%s\n' "$conversion"
}

conversion_wait_ready() {
  local sha="$1" image="$2" minimum="$3" try observed
  for ((try=0; try<15; try++)); do
    if observed="$(conversion_release_mode "$sha" "$image")" &&
      [[ "$observed" == marked || "$observed" == "$minimum" ]]; then
      printf '%s\n' "$observed"
      return 0
    fi
    if ((try < 14)); then sleep 2; fi
  done
  return 1
}

conversion_start() (
  local sha="$1"
  set_compose_argv document-conversion
  BUILD_SHA="$sha" "$DOCKER" "${COMPOSE_ARGV[@]}" up -d --force-recreate --no-build --pull never
)

conversion_record_line() {
  printf '%s %s %s %s %s %s %s %s\n' "$1" "$recovery_sha" "$recovery_image" "$recovery_mode" \
    "$candidate_sha" "$candidate_image" "$candidate_attempt" "$candidate_token_digest"
}

conversion_record_state() (
  local record
  record="$(mktemp "$conversion_state/.recovery.XXXXXXXX")" || return 1
  trap 'rm -f -- "$record"' EXIT
  conversion_record_line "$1" >"$record" && mv -T -- "$record" "$conversion_state/recovery"
)

conversion_read_recovery() {
  local file="$conversion_state/recovery" record extra
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%a' "$file")" == 0:600 ]] || return 1
  record="$(<"$file")"
  [[ "$record" != *$'\n'* ]] &&
    IFS=' ' read -r recovery_status recovery_sha recovery_image recovery_mode \
      candidate_sha candidate_image candidate_attempt candidate_token_digest extra <<<"$record" || return 1
  [[ "$recovery_status" =~ ^(pending|awaiting-readback|verified)$ &&
     "$recovery_sha" =~ ^[0-9a-f]{40}$ && "$recovery_image" =~ ^sha256:[0-9a-f]{64}$ &&
     "$recovery_mode" =~ ^(marked|unmarked)$ && "$candidate_sha" =~ ^[0-9a-f]{40}$ &&
     "$candidate_image" =~ ^sha256:[0-9a-f]{64}$ && "$candidate_attempt" =~ ^[1-9][0-9]{0,19}\.[1-9][0-9]{0,9}$ &&
     "$candidate_token_digest" =~ ^[0-9a-f]{64}$ && -z "$extra" ]]
}

conversion_token_digest() {
  local digest
  digest="$(printf '%s' "$conversion_token" | /usr/bin/sha256sum)" || return 1
  printf '%s\n' "${digest%% *}"
}

conversion_restore() {
  local dir="$1" observed
  conversion_record_state pending || return 1
  rm -f -- "$conversion_state/approval" || return 1
  require_clean_tracked_state "$dir" document-conversion before-rollback
  sync_verified_checkout document-conversion "$recovery_sha" "$dir" || return 1
  [[ "$("$DOCKER" image inspect "$conversion_stem-api:recovery-${recovery_image#sha256:}" --format '{{.Id}}')" == "$recovery_image" ]] ||
    return 1
  "$DOCKER" image tag "$recovery_image" "$conversion_stem-api:latest" || return 1
  conversion_start "$recovery_sha" &&
    observed="$(conversion_wait_ready "$recovery_sha" "$recovery_image" "$recovery_mode")" || return 1
  rm -- "$conversion_state/recovery" || return 1
  printf 'CONVERSION_ROLLBACK_VERIFIED sha=%s image=%s readiness=%s\n' "$recovery_sha" "$recovery_image" "$observed"
}

conversion_dispatch() (
  set +x
  set +a
  unset conversion_token conversion_readiness_key
  local conversion_token='' conversion_readiness_key='' conversion_state conversion_stem conversion_origin
  local recovery_status recovery_sha recovery_image recovery_mode
  local candidate_sha candidate_image candidate_attempt candidate_token_digest
  local action="$1" sha attempt image pending dir approval rechecked now
  shift
  case "$action" in
    prepare-current|recover-current) conversion_root_operator ;;
    current-status|begin-current|confirm-current|rollback-current)
      [[ "${SUDO_USER:-}" == ci-runner-conversion ]] || die 'dedicated conversion runner required' ;;
    *) die 'unsupported conversion operation' ;;
  esac
  conversion_state="$(conversion_state_dir)"
  if [[ "$action" != recover-current ]]; then
    [[ $# -eq 2 ]] || die 'expected a source SHA and workflow run attempt'
    sha="$(validate_sha "$1")"
    attempt="$2"
    [[ "$attempt" =~ ^[1-9][0-9]{0,19}\.[1-9][0-9]{0,9}$ ]] || die 'invalid workflow run attempt'
  else
    [[ $# -eq 0 ]] || die 'recovery takes no arguments'
  fi
  if [[ "$action" == current-status ]]; then
    if ! conversion_enabled; then
      echo 'CONVERSION_CURRENT_V3 disabled'
    elif image="$(conversion_live_approval "$sha" "$attempt")"; then
      echo 'CONVERSION_CURRENT_V3 ready'
    else
      [[ "$?" -eq 1 ]] || die 'cannot read conversion approval'
      echo 'CONVERSION_CURRENT_V3 pending'
    fi
    return
  fi
  exec 9>"$conversion_state/lock"
  flock -n 9 || die 'another conversion operation holds the lock'
  conversion_load_source
  dir="$(checkout_dir document-conversion)"
  if [[ -e "$dir" || -L "$dir" ]]; then conversion_require_checkout_control "$dir"; fi
  if [[ "$action" == recover-current ]]; then
    conversion_read_recovery || die 'no valid conversion recovery record'
    conversion_load_readiness_key
    conversion_restore "$dir" || die 'conversion recovery was not verified'
    return
  fi
  if [[ "$action" == confirm-current || "$action" == rollback-current ]]; then
    conversion_read_recovery || die 'no valid conversion recovery record'
    [[ "$recovery_status" != verified && "$candidate_sha" == "$sha" && "$candidate_attempt" == "$attempt" ]] ||
      die 'no unresolved conversion transaction for this attempt'
    conversion_read_token
    [[ "$(conversion_token_digest)" == "$candidate_token_digest" ]] || die 'conversion transaction credential mismatch'
    unset conversion_token
    conversion_load_readiness_key
    if [[ "$action" == rollback-current ]]; then
      conversion_restore "$dir" || die 'conversion recovery was not verified'
      return
    fi
    conversion_enabled || die 'conversion deployment disabled'
    [[ "$recovery_status" == awaiting-readback ]] || die 'conversion transaction requires recovery'
    [[ "$(conversion_release_mode "$sha" "$candidate_image")" == marked ]] ||
      die 'conversion candidate readiness was not verified'
    conversion_record_state verified || die 'cannot finalize conversion transaction'
    printf 'CONVERSION_CONFIRMED sha=%s image=%s\n' "$sha" "$candidate_image"
    return
  fi
  conversion_enabled || die 'conversion deployment disabled'
  if [[ -e "$conversion_state/recovery" || -L "$conversion_state/recovery" ]]; then
    conversion_read_recovery || die 'invalid conversion recovery record'
    [[ "$recovery_status" == verified ]] || die 'unresolved conversion recovery'
  fi
  conversion_read_token
  if [[ "$action" == prepare-current ]]; then
    rm -f -- "$conversion_state/approval"
    cmd_sync document-conversion "$sha" current
    cmd_build document-conversion
    image="$(conversion_image_id)"
    [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'invalid prepared conversion image'
    pending="$(mktemp "$conversion_state/.approval.XXXXXXXX")"
    trap 'rm -f -- "$pending"' EXIT
    conversion_assert_main "$sha"
    now="$(date +%s)" && [[ "$now" =~ ^[0-9]{1,10}$ ]] || die 'cannot determine conversion approval lifetime'
    printf '%s %s %s %s\n' "$sha" "$attempt" "$((now + 900))" "$image" >"$pending"
    mv -T -- "$pending" "$conversion_state/approval"
    printf 'CONVERSION_PREPARED sha=%s attempt=%s\n' "$sha" "$attempt"
    return
  fi

  approval="$(conversion_live_approval "$sha" "$attempt")" || die 'no current conversion approval'
  image="${approval%% *}"
  conversion_load_readiness_key
  require_clean_tracked_state "$dir" document-conversion before-activation
  [[ "$(head_sha document-conversion)" == "$sha" ]] || die 'prepared conversion checkout changed'
  [[ "$(conversion_image_id)" == "$image" ]] || die 'prepared conversion image changed'
  recovery_sha="$(conversion_served_sha)" || die 'no verified serving conversion predecessor'
  recovery_image="$(conversion_running_image)" || die 'no running conversion predecessor'
  [[ "$recovery_image" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'invalid serving conversion image'
  "$GIT" -C "$dir" merge-base --is-ancestor "$recovery_sha" "$sha" ||
    die 'serving conversion predecessor is not in the approved lineage'
  recovery_mode="$(conversion_release_mode "$recovery_sha" "$recovery_image")" &&
    [[ "$recovery_mode" == marked || "$recovery_sha" != "$sha" ]] ||
    die 'serving conversion predecessor failed functional readiness'
  candidate_sha="$sha"
  candidate_image="$image"
  candidate_attempt="$attempt"
  candidate_token_digest="$(conversion_token_digest)" || die 'cannot bind conversion transaction credential'
  # Pin the serving image before cutover, after confirming the approved image.
  "$DOCKER" image tag "$recovery_image" "$conversion_stem-api:recovery-${recovery_image#sha256:}"
  pending="$(mktemp "$conversion_state/.recovery.XXXXXXXX")"
  trap 'rm -f -- "$pending"' EXIT
  conversion_record_line pending >"$pending"
  conversion_assert_main "$sha"
  unset conversion_token
  [[ "$(conversion_image_id)" == "$image" ]] || die 'prepared conversion image changed'
  rechecked="$(conversion_live_approval "$sha" "$attempt")" && [[ "$rechecked" == "$approval" ]] ||
    die 'conversion approval expired or changed before cutover'
  rm -- "$conversion_state/approval"
  mv -T -- "$pending" "$conversion_state/recovery"
  trap - EXIT
  if conversion_start "$sha" && conversion_wait_ready "$sha" "$image" marked >/dev/null; then
    if conversion_record_state awaiting-readback; then
      printf 'CONVERSION_AWAITING_READBACK sha=%s image=%s\n' "$sha" "$image"
      return
    fi
  fi
  conversion_restore "$dir" || die 'conversion deployment failed and recovery was not verified'
  die 'conversion deployment failed; predecessor restored and verified'
)

cmd_ps()    { require_checkout "$1"; compose_env "$1"; set_compose_argv "$1"; "$DOCKER" "${COMPOSE_ARGV[@]}" ps; }
cmd_logs() {
  local n="${2:-100}"
  [[ "$n" =~ ^[0-9]{1,4}$ ]] || die 'log tail must be numeric'
  require_checkout "$1"; compose_env "$1"; set_compose_argv "$1"
  "$DOCKER" "${COMPOSE_ARGV[@]}" logs --tail="$n"
}

# Migrations run as root, because the runner must not hold the credentials that
# can rewrite the schema and must not be able to substitute the migration files.
cmd_migrate() {
  local svc="$1" dir relay parent
  [[ -n "${MIGRATE[$svc]+set}" ]] || die "service has no migration recipe: $svc"
  [[ -n "${ENVFILE[$svc]+set}" ]] || die 'migration requires a root-owned env file'
  require_checkout "$svc"
  dir="$(checkout_dir "$svc")"
  case "${MIGRATE[$svc]}" in
    pnpm-prisma)
      # The schema engine takes the database URL only as a process argument, which every local account can read in
      # /proc. The relay holds the password and gives Prisma a URL without one. No fallback to a direct run.
      # compose-run-prisma below still shows its URL.
      relay="/usr/local/lib/arcanada-compose-broker/${MIGRATE_RELAY_SHA}.py"
      for parent in /usr /usr/local /usr/local/lib /usr/local/lib/arcanada-compose-broker; do
        [[ -d "$parent" && ! -L "$parent" && "$(stat -c '%U' "$parent")" == root ]] || die 'unsafe relay parent'
        [[ $(( 8#$(stat -c '%a' "$parent") & 8#022 )) -eq 0 ]] || die 'writable relay parent'
      done
      [[ -f "$relay" && ! -L "$relay" && "$(stat -c '%U:%G:%a' "$relay")" == root:root:600 ]] || die 'relay custody'
      [[ "$(sha256sum "$relay" | cut -d' ' -f1)" == "$MIGRATE_RELAY_SHA" ]] || die 'relay source mismatch'
      ( cd "$dir"
        "$PNPM" install --frozen-lockfile
        set -o allexport
        # shellcheck disable=SC1090
        . "$(env_path "$svc")"
        set +o allexport
        /usr/bin/python3 -I "$relay" /run "$PNPM" exec prisma migrate deploy )
      ;;
    compose-run-prisma)
      compose_env "$svc"; set_compose_argv "$svc"
      "$DOCKER" "${COMPOSE_ARGV[@]}" run --rm -T --no-deps \
        --entrypoint sh api -c 'npx prisma migrate deploy'
      ;;
    *) die 'unknown migration recipe' ;;
  esac
  printf 'BROKER_MIGRATE_PASS service=%s\n' "$svc"
}

# Preserve the currently live image before a build overwrites :latest, so a
# rollback has something to roll back to.
IMAGE_ID_RESULT=''
muneral_container_image() {
  local container_id actual_image running
  set_compose_argv muneral
  container_id="$("$DOCKER" "${COMPOSE_ARGV[@]}" ps -q muneral-api)" ||
    die 'cannot identify the Muneral Compose container'
  [[ "$container_id" =~ ^[a-f0-9]{12,64}$ ]] ||
    die 'Muneral Compose service did not resolve to exactly one container'
  actual_image="$("$DOCKER" inspect --format '{{.Image}}' "$container_id")" ||
    die 'cannot inspect the Muneral container image'
  [[ "$actual_image" =~ ^sha256:[a-f0-9]{64}$ ]] ||
    die 'Muneral container image identity is invalid'
  running="$("$DOCKER" inspect --format '{{.State.Running}}' "$container_id")" ||
    die 'cannot inspect the Muneral container state'
  [[ "$running" == 'true' ]] || die 'Muneral container is not running'
  MUNERAL_CONTAINER_ID="$container_id"
  MUNERAL_CONTAINER_IMAGE_ID="$actual_image"
}

docker_image_id() {
  local ref="$1" image_id
  image_id="$("$DOCKER" image inspect "$ref" --format '{{.Id}}')" ||
    die "cannot resolve image identity: $ref"
  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] ||
    die "invalid image identity: $ref"
  IMAGE_ID_RESULT="$image_id"
}

muneral_health_check() {
  local attempt status
  for attempt in 1 2 3; do
    if status="$("$CURL" --fail --silent --show-error --max-time 5 \
      --output /dev/null --write-out '%{http_code}' "$MUNERAL_HEALTH_URL")"; then
      [[ "$status" == '200' ]] && return 0
    fi
    if [[ "$attempt" -lt 3 ]]; then sleep 2; fi
  done
  die 'Muneral loopback health check failed'
}

verify_muneral_image() {
  local expected="$1" initial_container initial_image
  muneral_container_image
  initial_container="$MUNERAL_CONTAINER_ID"
  initial_image="$MUNERAL_CONTAINER_IMAGE_ID"
  muneral_health_check
  muneral_container_image
  [[ "$MUNERAL_CONTAINER_ID" == "$initial_container" &&
     "$MUNERAL_CONTAINER_IMAGE_ID" == "$initial_image" ]] ||
    die 'Muneral container identity changed during health verification'
  [[ "$MUNERAL_CONTAINER_IMAGE_ID" == "$expected" ]] ||
    die 'Muneral container image does not match the broker-expected image'
}

cmd_tag_rotate() {
  local svc="$1" img
  [[ -n "${IMAGE[$svc]+set}" ]] || die "service has no local image: $svc"
  img="${IMAGE[$svc]}"
  if [[ "$svc" == 'muneral' ]]; then
    require_checkout "$svc"
    muneral_container_image
    docker_image_id "${img}:latest"
    [[ "$MUNERAL_CONTAINER_IMAGE_ID" == "$IMAGE_ID_RESULT" ]] ||
      die 'Muneral :latest does not identify the currently running image'
    "$DOCKER" tag "$MUNERAL_CONTAINER_IMAGE_ID" "${img}:previous"
    docker_image_id "${img}:previous"
    [[ "$IMAGE_ID_RESULT" == "$MUNERAL_CONTAINER_IMAGE_ID" ]] ||
      die 'Muneral previous image tag did not preserve the running image'
    printf 'BROKER_TAG_ROTATE_PASS service=%s running-image-preserved=%s\n' \
      "$svc" "$MUNERAL_CONTAINER_IMAGE_ID"
    return 0
  fi
  if "$DOCKER" image inspect "${img}:latest" >/dev/null 2>&1; then
    "$DOCKER" tag "${img}:latest" "${img}:previous"
    printf 'BROKER_TAG_ROTATE_PASS service=%s %s:latest -> %s:previous\n' "$svc" "$img" "$img"
  else
    printf 'BROKER_TAG_ROTATE_SKIP service=%s no prior %s:latest\n' "$svc" "$img"
  fi
}

cmd_tag_release() {
  local svc="$1" img sha
  [[ -n "${IMAGE[$svc]+set}" ]] || die "service has no local image: $svc"
  require_checkout "$svc"
  img="${IMAGE[$svc]}"; sha="$(head_sha "$svc")"
  "$DOCKER" tag "${img}:latest" "${img}:${sha}"
  printf 'BROKER_TAG_RELEASE_PASS service=%s %s:%s\n' "$svc" "$img" "$sha"
}

cmd_image_id() {
  local svc="$1" img sha
  [[ -n "${IMAGE[$svc]+set}" ]] || die "service has no local image: $svc"
  require_checkout "$svc"
  img="${IMAGE[$svc]}"; sha="$(head_sha "$svc")"
  "$DOCKER" image inspect "${img}:${sha}" --format '{{.Id}}'
}

# The digest the verifier compares against is resolved here, from the tag the
# broker itself applied. A caller that could name it could pass verification
# while running a different image.
cmd_verify() {
  local svc="$1" dir script expected
  [[ -n "${VERIFY[$svc]+set}" ]] || die "service has no verify script: $svc"
  require_checkout "$svc"
  if [[ "${VERIFY[$svc]}" == '@broker:muneral' ]]; then
    expected="$(cmd_image_id "$svc")"
    [[ "$expected" =~ ^sha256:[a-f0-9]{64}$ ]] ||
      die 'broker-derived Muneral image identity is invalid'
    verify_muneral_image "$expected"
    printf 'BROKER_VERIFY_PASS service=muneral image=%s health=loopback-200\n' "$expected"
    return 0
  fi
  dir="$(checkout_dir "$svc")"
  script="$dir/${VERIFY[$svc]}"
  [[ -f "$script" && ! -L "$script" ]] || die 'verify script missing or not a regular file'
  expected="$(cmd_image_id "$svc")"
  compose_env "$svc"
  # INFRA-0378: the verify script defaults its failure dump to a FIXED
  # name under /tmp, so each run destroyed the previous run's evidence and
  # a reboot destroyed all of it. The 2026-08-12 transcribator rollback --
  # which left production on stale code for a week -- was already
  # undiagnosable when found. Give every invocation its own root-owned
  # file that outlives the incident.
  mkdir -p /var/log/arcanada-deploy && chmod 750 /var/log/arcanada-deploy
  local failure_log
  failure_log="/var/log/arcanada-deploy/verify-${svc}-$(date -u +%Y%m%dT%H%M%SZ).log"
  # INFRA-0379: hand the verify script the Ops Bot key so its FATAL branch
  # can actually raise the alarm. sudo strips the CI environment (the
  # sudoers grant carries no SETENV, deliberately) and compose_env exports
  # only BUILD_SHA, so before this the notifier printed "OPSBOT_API_KEY not
  # set — skipping" and the deploy reported success while production ran
  # rolled-back code. Read from the ROOT-OWNED env file, which the runner
  # account cannot read; never exported to compose or written to the
  # checkout.
  local opsbot_key=''
  if [[ -n "${ENVFILE[$svc]+set}" && -r "${ENVFILE[$svc]}" ]]; then
    opsbot_key="$(sed -n 's/^OPSBOT_API_KEY=//p' "${ENVFILE[$svc]}" | head -n1)"
  fi
  ( cd "$dir"
    EXPECTED_IMAGE_SHA="$expected" \
    GITHUB_SHA="$(head_sha "$svc")" \
    COMPOSE_FILE="${COMPOSE[$svc]}" \
    VERIFY_FAILURE_LOG="$failure_log" \
    OPSBOT_API_KEY="$opsbot_key" \
    bash "$script" )
}

# Rollback ends with its own verification, and a rollback that is not verified
# is a rollback that might have restored nothing. The bgutil provider is
# excluded because it is not recreated here, and no expected digest is passed
# because the image being restored is deliberately the previous one.
cmd_rollback() {
  local svc="$1" img dir script
  local -a services
  [[ -n "${IMAGE[$svc]+set}" && -n "${ROLLBACK_SERVICES[$svc]+set}" ]] ||
    die "service has no rollback recipe: $svc"
  require_checkout "$svc"
  img="${IMAGE[$svc]}"
  if [[ "$svc" == 'muneral' ]]; then
    docker_image_id "${img}:previous"
    local expected_previous="$IMAGE_ID_RESULT"
    "$DOCKER" tag "$expected_previous" "${img}:latest"
    docker_image_id "${img}:latest"
    [[ "$IMAGE_ID_RESULT" == "$expected_previous" ]] ||
      die 'Muneral latest tag did not select the captured previous image'
    compose_env "$svc"; set_compose_argv "$svc"
    IFS=' ' read -r -a services <<< "${ROLLBACK_SERVICES[$svc]}"
    "$DOCKER" "${COMPOSE_ARGV[@]}" up -d --force-recreate "${services[@]}"
    verify_muneral_image "$expected_previous"
    printf 'BROKER_ROLLBACK_PASS service=muneral image=%s health=loopback-200\n' \
      "$expected_previous"
    return 0
  fi
  "$DOCKER" image inspect "${img}:previous" >/dev/null 2>&1 ||
    die 'no :previous image — first deploy or pruned; cannot roll back'
  "$DOCKER" tag "${img}:previous" "${img}:latest"
  compose_env "$svc"; set_compose_argv "$svc"
  IFS=' ' read -r -a services <<< "${ROLLBACK_SERVICES[$svc]}"
  "$DOCKER" "${COMPOSE_ARGV[@]}" up -d --force-recreate "${services[@]}"
  if [[ -n "${VERIFY[$svc]+set}" ]]; then
    sleep 30
    dir="$(checkout_dir "$svc")"
    script="$dir/${VERIFY[$svc]}"
    [[ -f "$script" && ! -L "$script" ]] || die 'verify script missing or not a regular file'
    ( cd "$dir"
      VERIFY_REQUIRE_BGUTIL_PROVIDER=0 \
      COMPOSE_FILE="${COMPOSE[$svc]}" \
      bash "$script" )
  fi
  printf 'BROKER_ROLLBACK_PASS service=%s\n' "$svc"
}

cmd_promote() {
  local svc="$1" img
  [[ -n "${IMAGE[$svc]+set}" ]] || die "service has no local image: $svc"
  img="${IMAGE[$svc]}"
  "$DOCKER" tag "${img}:latest" "${img}:stable"
  printf 'BROKER_PROMOTE_PASS service=%s %s:stable\n' "$svc" "$img"
}

cmd_prune() { "$DOCKER" image prune --filter 'until=336h' -f; }

# INFRA-0417 — an EPHEMERAL registry credential for services whose release
# image lives in a private GHCR package.
#
# Why this is needed at all: `cmd_pull` runs as root, and root's docker config
# on both arcana-prod and arcana-prd holds no registry auth (verified: `auths`
# is empty on each). A service whose image is public pulls fine; a private one
# fails with `unauthorized`. Until now the only service in this table pulling a
# private image got away with it because the image already happened to be on
# the host from an earlier build — a coincidence, not a mechanism, and one that
# does not survive a move to another machine.
#
# Why not a stored credential: a long-lived token in /root/.docker is exactly
# how auth-arcana's registry access was lost once already (INFRA-0434) — it
# expired, nothing re-established it, and production deploys became silently
# impossible for a month. So the workflow calls `registry-login` immediately
# before the pull with its per-run GITHUB_TOKEN and `registry-logout` after.
# Nothing durable is stored, so there is nothing left to expire.
#
# Narrow on purpose, following the reviewed auth-arcana-ghcr-login helper: the
# registry is compiled in, the token is read from stdin ONLY (never argv, where
# /proc/<pid>/cmdline would expose it), the username is pattern-checked so it
# cannot smuggle flags into `docker login`, and nothing is echoed.
#
# The login it establishes is a property of the HOST's docker config, not of
# the named service, so the service argument would otherwise be decoration. It
# is not: only services declared here may reach these two verbs, so adding a
# service to the deploy allowlist does not silently also grant it the ability
# to place a registry credential on the host.
readonly REGISTRY='ghcr.io'
declare -rA REGISTRY_AUTH=(
  [verdicus]='yes'
  [talomnia-backend]='yes'
)

cmd_registry_login() {
  local svc="$1" user="$2" token=''
  [[ -n "${REGISTRY_AUTH[$svc]+set}" ]] ||
    die "service may not establish a registry credential: $svc"
  [[ "$user" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$ ]] ||
    die 'implausible registry username'
  read -r -t 10 token </dev/stdin || true
  [[ -n "$token" ]] || die 'registry login needs a credential on stdin'
  [[ "$token" =~ ^[A-Za-z0-9_.-]{20,512}$ ]] || die 'malformed registry credential'
  printf '%s' "$token" |
    "$DOCKER" login "$REGISTRY" -u "$user" --password-stdin >/dev/null
  printf 'registry-login: authenticated to %s\n' "$REGISTRY"
}

cmd_registry_logout() {
  local svc="$1"
  [[ -n "${REGISTRY_AUTH[$svc]+set}" ]] ||
    die "service may not clear a registry credential: $svc"
  "$DOCKER" logout "$REGISTRY" >/dev/null 2>&1 || true
  printf 'registry-logout: cleared %s\n' "$REGISTRY"
}

cmd_run_deploy() {
  local svc="$1" dir script
  [[ -n "${SCRIPT[$svc]+set}" ]] || die "service has no deploy script: $svc"
  require_checkout "$svc"
  dir="$(checkout_dir "$svc")"
  script="$dir/${SCRIPT[$svc]}"
  [[ -f "$script" && ! -L "$script" ]] || die 'deploy script missing or not a regular file'
  compose_env "$svc"
  ( cd "$dir" && bash "$script" )
  printf 'BROKER_RUN_DEPLOY_PASS service=%s\n' "$svc"
}

# Defends against a silent no-op build: a container that was not recreated is
# running the previous code no matter how green the deploy looks.
cmd_freshness() {
  local svc="$1" name max created age
  [[ -n "${CONTAINER[$svc]+set}" && -n "${MAXAGE[$svc]+set}" ]] ||
    die "service has no freshness contract: $svc"
  name="${CONTAINER[$svc]}"; max="${MAXAGE[$svc]}"
  created="$("$DOCKER" inspect "$name" --format '{{.Created}}')"
  age=$(( $(date +%s) - $(date -d "$created" +%s) ))
  [[ "$age" -le "$max" ]] ||
    die "container ${name} is ${age}s old (limit ${max}s) — deploy did not recreate it"
  printf 'BROKER_FRESHNESS_PASS service=%s age=%ss\n' "$svc" "$age"
}

cmd_smoke() {
  local svc="$1" name argv
  [[ -n "${CONTAINER[$svc]+set}" && -n "${SMOKE[$svc]+set}" ]] ||
    die "service has no smoke check: $svc"
  name="${CONTAINER[$svc]}"
  IFS=' ' read -r -a argv <<< "${SMOKE[$svc]}"
  "$DOCKER" exec "$name" "${argv[@]}"
  printf 'BROKER_SMOKE_PASS service=%s\n' "$svc"
}

cmd_env_get() {
  local svc="$1" key="$2" name allowed found=0
  local -a allowlist
  [[ -n "${CONTAINER[$svc]+set}" && -n "${ENVKEYS[$svc]+set}" ]] ||
    die "service exposes no environment keys: $svc"
  [[ "$key" =~ ^[A-Z][A-Z0-9_]{0,63}$ ]] || die 'invalid environment key'
  # Explicit IFS: the script-wide IFS excludes the space these lists use.
  IFS=' ' read -r -a allowlist <<< "${ENVKEYS[$svc]}"
  for allowed in "${allowlist[@]}"; do
    [[ "$allowed" == "$key" ]] && found=1
  done
  [[ "$found" -eq 1 ]] || die "environment key not readable: $key"
  name="${CONTAINER[$svc]}"
  "$DOCKER" inspect "$name" --format '{{range .Config.Env}}{{println .}}{{end}}' |
    awk -F= -v k="$key" '$1 == k { print substr($0, length(k) + 2); exit }'
}

cmd_aggregate_readback() {
  local svc="$1" dir script
  [[ -n "${AGGREGATE_READBACK[$svc]+set}" ]] ||
    die "service has no aggregate readback: $svc"
  require_checkout "$svc"
  dir="$(checkout_dir "$svc")"
  script="$dir/${AGGREGATE_READBACK[$svc]}"
  [[ -f "$script" && ! -L "$script" ]] ||
    die 'aggregate readback helper missing or not a regular file'
  set_root_env_path "$svc"
  (
    cd "$dir"
    set -o allexport
    # shellcheck disable=SC1090
    . "$ROOT_ENV_PATH"
    set +o allexport
    "$NODE" "$script"
  )
}

# KCP-0017 is a first install only. The caller can name one reviewed main SHA;
# it cannot supply a Compose path, image, command, project or environment. A
# later upgrade needs its own transaction so that rollback has a prior version.
kc_health() {
  local url="$1" status
  status="$("$CURL" --fail --silent --show-error --max-time 5 \
    --output /dev/null --write-out '%{http_code}' "$url")" || return 1
  [[ "$status" == 200 ]]
}

kc_wait_ready() {
  local deadline now image running
  deadline=$(( $(/usr/bin/date +%s) + KC_READINESS_TIMEOUT ))
  while :; do
    image="$(/usr/bin/timeout -k 1 "$KC_INSPECT_TIMEOUT" "$DOCKER" inspect --format '{{.Image}}' "$KC_CONTAINER")" || image=''
    [[ -z "$image" || "$image" == "$KC_IMAGE_ID" ]] || return 1
    if [[ "$image" == "$KC_IMAGE_ID" ]]; then
      running="$(/usr/bin/timeout -k 1 "$KC_INSPECT_TIMEOUT" "$DOCKER" inspect --format '{{.State.Running}}' "$KC_CONTAINER")" || running=''
      if [[ "$running" == true ]] && kc_health "$KC_PROJECT_HEALTH_URL" 2>/dev/null; then return 0; fi
    fi
    now="$(/usr/bin/date +%s)"
    ((now < deadline)) || return 1
    sleep "$KC_READINESS_POLL_SECONDS"
  done
}

kc_capture_failure_logs() {
  local log_file
  [[ ! -L "$KC_DIAGNOSTIC_ROOT" ]] || return 1
  install -d -m 0700 "$KC_DIAGNOSTIC_ROOT" || return 1
  [[ "$(stat -c '%U:%a' "$KC_DIAGNOSTIC_ROOT")" == root:700 ]] || return 1
  log_file="$(mktemp "$KC_DIAGNOSTIC_ROOT/project.XXXXXXXX.log")" || return 1
  chmod 0600 "$log_file" || return 1
  # Docker output goes only through this bounded redactor into a root-only file.
  # Secret-bearing lines are removed entirely; no raw container log is printed.
  if ! /usr/bin/timeout -k 1 "$KC_LOG_TIMEOUT" "$DOCKER" logs --tail 200 "$KC_CONTAINER" 2>&1 | /usr/bin/python3 -I -c '
import re, sys
data = sys.stdin.buffer.read(1048577)
if len(data) > 1048576:
    sys.stdout.buffer.write(b"[DIAGNOSTIC_LOG_TOO_LARGE]\n")
else:
    sensitive = re.compile(rb"(?i)postgres(?:ql)?[:=]|database[_ -]?url|password|token|secret|authorization|api[_-]?key|pgpass")
    for line in data.splitlines(keepends=True):
        sys.stdout.buffer.write(b"[REDACTED_SENSITIVE_LINE]\n" if sensitive.search(line) else line)
' >"$log_file"; then
    printf '[DIAGNOSTIC_LOG_CAPTURE_FAILED]\n' >"$log_file"
  fi
  printf 'KC_PROJECT_DIAGNOSTIC_LOG=%s\n' "$log_file" >&2
}

kc_container_image() {
  local image running
  image="$("$DOCKER" inspect --format '{{.Image}}' "$KC_CONTAINER")" || return 1
  running="$("$DOCKER" inspect --format '{{.State.Running}}' "$KC_CONTAINER")" || return 1
  [[ "$running" == true ]] || return 1
  case "$image" in
    "$KC_OLD_IMAGE_ID") KC_IMAGE_ID="$KC_OLD_IMAGE_ID"; KC_IMAGE_REF="$KC_OLD_IMAGE_REF" ;;
    "$KC_NEW_IMAGE_ID") KC_IMAGE_ID="$KC_NEW_IMAGE_ID"; KC_IMAGE_REF="$KC_NEW_IMAGE_REF" ;;
    *) return 1 ;;
  esac
}

kc_compose() {
  require_checkout knowledge-contract-scrutator
  set_compose_argv knowledge-contract-scrutator
}

cmd_kc_stop() {
  kc_compose
  "$DOCKER" "${COMPOSE_ARGV[@]}" down || return 1
  printf 'KC_PROJECT_STOP_PASS project=knowledge-contract-scrutator\n'
}

kc_pair_id_for_ref() {
  case "$1" in
    "$KC_OLD_IMAGE_REF") printf '%s\n' "$KC_OLD_IMAGE_ID" ;;
    "$KC_NEW_IMAGE_REF") printf '%s\n' "$KC_NEW_IMAGE_ID" ;;
    *) return 1 ;;
  esac
}

# Select the pair named by the rendered Compose image; refuse any image outside the reviewed set.
kc_select_pair() {
  local ref id
  ref="$("$DOCKER" "${COMPOSE_ARGV[@]}" config --images)" || return 1
  id="$(kc_pair_id_for_ref "$ref")" || return 1
  KC_IMAGE_REF="$ref"
  KC_IMAGE_ID="$id"
}

kc_config_contract() {
  # Compose renders env_file values into JSON, so stdout goes only to this
  # parser; neither the JSON nor a database URL is printed or stored.
  "$DOCKER" "${COMPOSE_ARGV[@]}" config --format json | /usr/bin/python3 -I -c '
import json, sys
from urllib.parse import urlsplit
def require(ok):
    if not ok:
        raise ValueError("isolation contract")
try:
    cfg = json.load(sys.stdin)
    # Top-level keys by ALLOWLIST: docker compose renders exactly name, services and networks
    # for the reviewed compose files. volumes, secrets, configs, x-* extensions and include are
    # refused because they are not listed.
    require(isinstance(cfg, dict) and set(cfg) <= {"name", "services", "networks"})
    require(cfg.get("name") == "knowledge-contract-scrutator")
    services = cfg["services"]
    require(set(services) == {"scrutator"})
    svc = services["scrutator"]
    networks = cfg.get("networks", {})
    network = networks["default"]
    require(network.get("name") == "knowledge-contract-scrutator_default")
    # The default network entry is exactly what docker compose renders for the reviewed files:
    # {"name": ..., "ipam": {}}. driver, driver_opts, labels, internal, enable_ipv6, attachable,
    # external and any ipam content are refused because they are not rendered there.
    require(set(network) == {"name", "ipam"} and network["ipam"] == {})
    # KCP-0017 step 2: exactly two reviewed network/introspection variants.
    #   PUBLIC:   the project default network only, and the public introspection URL.
    #   INTERNAL: the default network plus exactly one external network, key "auth-arcana-ai",
    #             name "auth-arcana-ai_default" (the Auth Arcana AI compose network), attached to
    #             the service, and exactly the internal introspection URL on that network.
    # Any other network set, name, attachment or URL is refused; the URL and the network are
    # accepted only together.
    introspect_raw = svc["environment"]["SCRUTATOR_AUTH_ARCANA_INTROSPECT_URL"]
    require(isinstance(introspect_raw, str))
    if set(networks) == {"default"}:
        require(svc.get("networks") == {"default": None})
        # Exact string, as for INTERNAL: a parsed check folded the host case and let
        # `https://AUTH.ARCANADA.AI/...` through.
        require(introspect_raw ==
                "https://auth.arcanada.ai/api/v1/api-keys/knowledge-contract/introspect")
    elif set(networks) == {"default", "auth-arcana-ai"}:
        auth_net = networks["auth-arcana-ai"]
        require(set(auth_net) <= {"name", "external", "ipam"})
        require(auth_net.get("name") == "auth-arcana-ai_default")
        require(auth_net.get("external") is True and not auth_net.get("ipam"))
        require(svc.get("networks") == {"default": None, "auth-arcana-ai": None})
        require(introspect_raw ==
                "http://auth-arcana-ai-app-1:3200/api/v1/api-keys/knowledge-contract/introspect")
    else:
        require(False)
    # KCP-0017 step 2 re-review: the service is validated by ALLOWLIST, for both variants. Each
    # denylist was bypassed by the next key (resolver/loader environment, healthcheck or command
    # running code in a root container on the shared network). The allowed keys are exactly the
    # ones docker compose renders for the reviewed compose files; command and entrypoint are
    # rendered as null and must stay null. Anything else (user, tmpfs, post_start, uts,
    # userns_mode, runtime, network_mode, privileged, cap_add, extra_hosts, dns*, sysctls, volumes,
    # devices, security_opt, ulimits, ...) is refused because it is not listed.
    require(set(svc) <= {"image", "container_name", "environment", "ports", "restart",
                         "healthcheck", "networks", "command", "entrypoint"})
    require(svc.get("command") is None and svc.get("entrypoint") is None)
    require(svc.get("container_name") == "knowledge-contract-scrutator-scrutator-1")
    require(svc.get("image") in (sys.argv[1], sys.argv[2]))
    require(svc.get("restart") == "unless-stopped")
    require(svc.get("healthcheck") == {
        "test": ["CMD", "curl", "--fail", "--silent", "http://127.0.0.1:8310/health"],
        "interval": "30s", "timeout": "5s", "retries": 3})
    require(svc.get("ports") == [{"mode": "ingress", "target": 8310,
        "published": "8311", "protocol": "tcp", "host_ip": "127.0.0.1"}])
    env = svc["environment"]
    require(isinstance(env, dict))
    # Environment: an exact key set. Compose renders env_file values (the root .env) into this
    # mapping, so every proxy, resolver (LOCALDOMAIN, RES_OPTIONS, HOSTALIASES), loader
    # (LD_PRELOAD, PYTHONPATH), CA bundle or other key is refused because it is not listed, in
    # any spelling. Required keys must be present; optional keys are absent or pinned below.
    required_env = {"SCRUTATOR_HOST", "SCRUTATOR_PORT", "SCRUTATOR_AUTH_ENFORCE",
                    "SCRUTATOR_AUTH_ARCANA_INTROSPECT_URL", "SCRUTATOR_AUTH_SERVICE_AUDIENCE",
                    "SCRUTATOR_AUTH_SERVICE_SCOPE", "SCRUTATOR_FEEDER_NAMESPACES",
                    "SCRUTATOR_DATABASE_URL"}
    # KCP-0035: the project instance reaches embeddings over the mesh address (its bridge network
    # cannot use the default localhost), with the same dense/sparse and timeout as the shared
    # instance. Each governed key is absent (the previous pair still validates for rollback) or
    # exactly the reviewed value.
    governed = {
        "SCRUTATOR_EMBEDDING_API_URL": "http://100.90.7.20:8300",
        "SCRUTATOR_EMBEDDING_DENSE_SPARSE_ENABLED": "true",
        "SCRUTATOR_EMBEDDING_TIMEOUT": "300",
    }
    # KCP-0017 exact bytes: the project instance may serve exact document bytes for exactly the
    # knowledge-contract namespace. Both keys are absent (the previous checkout still validates for
    # rollback) or both present with exactly these strings. The namespaces value must be this JSON
    # string: a plain string stops the app at import, and the flag without the list would enable
    # every non-skills namespace.
    exact_bytes = {
        "SCRUTATOR_EVIDENCE_EXACT_BYTES": "true",
        "SCRUTATOR_EVIDENCE_EXACT_NAMESPACES": "[\"knowledge-contract\"]",
    }
    optional_env = {"SCRUTATOR_PROJECT_WRITE_NAMESPACE"} | set(governed) | set(exact_bytes)
    require(required_env <= set(env) <= required_env | optional_env)
    require(all(isinstance(value, str) for value in env.values()))
    require(env["SCRUTATOR_HOST"] == "0.0.0.0")
    require(env["SCRUTATOR_PORT"] == "8310")
    require(env["SCRUTATOR_AUTH_ENFORCE"] == "true")
    require(env["SCRUTATOR_AUTH_SERVICE_AUDIENCE"] == "urn:arcanada:scrutator:knowledge-contract")
    require(env["SCRUTATOR_AUTH_SERVICE_SCOPE"] == "kb:knowledge-contract.read")
    require(env["SCRUTATOR_FEEDER_NAMESPACES"] == "knowledge-contract")
    # KCP-0033: the project write opt-in may name only this namespace; absent keeps it off.
    require(env.get("SCRUTATOR_PROJECT_WRITE_NAMESPACE") in (None, "knowledge-contract"))
    for key, wanted in governed.items():
        require(key not in env or env[key] == wanted)
    exact_present = [key in env for key in exact_bytes]
    require(all(exact_present) or not any(exact_present))
    for key, wanted in exact_bytes.items():
        require(key not in env or env[key] == wanted)
    dsn = urlsplit(env["SCRUTATOR_DATABASE_URL"])
    require(dsn.scheme in ("postgres", "postgresql"))
    require(dsn.username == "kc_scrutator_app" and bool(dsn.password))
    require(dsn.hostname == "100.97.136.74" and dsn.port == 5432)
    require(dsn.path == "/knowledge_contract" and not dsn.query and not dsn.fragment)
except (KeyError, TypeError, ValueError, IndexError, json.JSONDecodeError):
    sys.exit(1)
' "$KC_OLD_IMAGE_REF" "$KC_NEW_IMAGE_REF" || die 'project Compose isolation contract failed'
}

kcc_config_contract() {
  # KB-CONS-02: the rendered effective configuration of the kc-corpus instance, validated before any
  # build or start. Compose renders env_file values into JSON, so stdout goes only to this parser; neither
  # the JSON, the database URL nor the feeder capability is printed or stored.
  "$DOCKER" "${COMPOSE_ARGV[@]}" config --format json | /usr/bin/python3 -I -c '
import json, re, sys
from urllib.parse import urlsplit
def require(ok):
    if not ok:
        raise ValueError("isolation contract")
try:
    build_sha, checkout = sys.argv[1], sys.argv[2]
    require(re.fullmatch(r"[0-9a-f]{40}", build_sha) is not None)
    cfg = json.load(sys.stdin)
    require(isinstance(cfg, dict) and set(cfg) <= {"name", "services", "networks"})
    require(cfg.get("name") == "kc-corpus-scrutator")
    services = cfg["services"]
    require(set(services) == {"scrutator"})
    svc = services["scrutator"]
    network = cfg["networks"]["default"]
    require(set(cfg["networks"]) == {"default"})
    require(network.get("name") == "kc-corpus-scrutator_default")
    require(set(network) == {"name", "ipam"} and network["ipam"] == {})
    require(set(svc) <= {"image", "build", "container_name", "labels", "environment", "ports", "restart",
                         "healthcheck", "networks", "command", "entrypoint"})
    require(svc.get("command") is None and svc.get("entrypoint") is None)
    require(svc.get("networks") == {"default": None})
    require(svc.get("container_name") == "kc-corpus-scrutator-scrutator-1")
    require(svc.get("image") == "kc-corpus-scrutator:" + build_sha)
    require(svc.get("labels") == {"org.opencontainers.image.revision": build_sha})
    require(svc.get("build") == {"context": checkout, "dockerfile": "Dockerfile", "target": "production",
                                 "labels": {"org.opencontainers.image.revision": build_sha}})
    require(svc.get("restart") == "unless-stopped")
    require(svc.get("healthcheck") == {
        "test": ["CMD", "curl", "--fail", "--silent", "http://127.0.0.1:8310/health"],
        "interval": "30s", "timeout": "5s", "retries": 3})
    require(svc.get("ports") == [{"mode": "ingress", "target": 8310,
        "published": "8312", "protocol": "tcp", "host_ip": "127.0.0.1"}])
    env = svc["environment"]
    require(isinstance(env, dict) and all(isinstance(v, str) for v in env.values()))
    # Exact key set: every other key (proxy, resolver, loader, CA bundle, other feeder/writer/rollback
    # capabilities, introspection or project-write opt-ins) is refused because it is not listed.
    require(set(env) == {"SCRUTATOR_HOST", "SCRUTATOR_PORT", "SCRUTATOR_AUTH_ENFORCE",
                         "SCRUTATOR_FEEDER_NAMESPACES", "SCRUTATOR_FEEDER_TOKEN",
                         "SCRUTATOR_EVIDENCE_EXACT_BYTES", "SCRUTATOR_EVIDENCE_EXACT_NAMESPACES",
                         "SCRUTATOR_EVIDENCE_EXACT_REQUIRED_NAMESPACES", "SCRUTATOR_EMBEDDING_API_URL",
                         "SCRUTATOR_EMBEDDING_DENSE_SPARSE_ENABLED", "SCRUTATOR_EMBEDDING_TIMEOUT",
                         "SCRUTATOR_DATABASE_URL"})
    require(env["SCRUTATOR_HOST"] == "0.0.0.0" and env["SCRUTATOR_PORT"] == "8310")
    require(env["SCRUTATOR_AUTH_ENFORCE"] == "true")
    require(env["SCRUTATOR_FEEDER_NAMESPACES"] == "kc-corpus")
    require(re.fullmatch(r"[A-Za-z0-9_-]{32,}", env["SCRUTATOR_FEEDER_TOKEN"]) is not None)
    require(env["SCRUTATOR_EVIDENCE_EXACT_BYTES"] == "true")
    require(env["SCRUTATOR_EVIDENCE_EXACT_NAMESPACES"] == "[\"kc-corpus\"]")
    require(env["SCRUTATOR_EVIDENCE_EXACT_REQUIRED_NAMESPACES"] == "[\"kc-corpus\"]")
    require(env["SCRUTATOR_EMBEDDING_API_URL"] == "http://100.90.7.20:8300")
    require(env["SCRUTATOR_EMBEDDING_DENSE_SPARSE_ENABLED"] == "true")
    require(env["SCRUTATOR_EMBEDDING_TIMEOUT"] == "300")
    dsn = urlsplit(env["SCRUTATOR_DATABASE_URL"])
    require(dsn.scheme in ("postgres", "postgresql"))
    require(dsn.username == "kc_corpus_scrutator_app" and bool(dsn.password))
    require(dsn.hostname == "100.97.136.74" and dsn.port == 5432)
    require(dsn.path == "/kc_corpus" and not dsn.query and not dsn.fragment)
except (KeyError, TypeError, ValueError, IndexError, json.JSONDecodeError):
    sys.exit(1)
' "${BUILD_SHA:-}" "$(checkout_dir kc-corpus-scrutator)" || die 'kc-corpus Compose isolation contract failed'
}

cmd_kc_status() {
  kc_compose
  kc_container_image || die 'project container is absent, stopped or has the wrong image'
  kc_health "$KC_PROJECT_HEALTH_URL" || die 'project loopback health failed'
  kc_health "$KC_SHARED_HEALTH_URL" || die 'shared Scrutator loopback health failed'
  printf 'KC_PROJECT_STATUS_PASS project=knowledge-contract-scrutator image=%s sha=%s\n' \
    "$KC_IMAGE_ID" "$(head_sha knowledge-contract-scrutator)"
}

cmd_kc_deploy() {
  local sha="$1" image_ref image_id project_containers
  set_root_env_path knowledge-contract-scrutator
  [[ "$(stat -c '%a' -- "$ROOT_ENV_PATH")" == 600 ]] || die 'project env must be mode 0600'
  kc_health "$KC_SHARED_HEALTH_URL" || die 'shared Scrutator unhealthy before project install'
  if "$DOCKER" container inspect "$KC_CONTAINER" >/dev/null 2>&1; then
    die 'project container already exists; initial-install verb refuses upgrades'
  fi
  project_containers="$("$DOCKER" ps -a -q \
    --filter 'label=com.docker.compose.project=knowledge-contract-scrutator')" ||
    die 'cannot inspect existing project containers'
  [[ -z "$project_containers" ]] || die 'project already has a container; initial install refused'
  if kc_health "$KC_PROJECT_HEALTH_URL"; then die 'project port already serves HTTP'; fi
  cmd_sync knowledge-contract-scrutator "$sha"
  kc_compose
  "$DOCKER" "${COMPOSE_ARGV[@]}" config -q || die 'project Compose preflight failed'
  kc_config_contract
  image_ref="$("$DOCKER" "${COMPOSE_ARGV[@]}" config --images)" || die 'cannot read project image'
  kc_select_pair || die 'project Compose image reference mismatch'
  [[ "$image_ref" == "$KC_IMAGE_REF" ]] || die 'project Compose image reference mismatch'
  image_id="$("$DOCKER" image inspect "$image_ref" --format '{{.Id}}')" || die 'project image missing'
  [[ "$image_id" == "$KC_IMAGE_ID" ]] || die 'project image digest mismatch'
  if ! "$DOCKER" "${COMPOSE_ARGV[@]}" up -d --no-build --no-deps scrutator; then
    kc_capture_failure_logs || printf 'KC_PROJECT_DIAGNOSTIC_LOG_UNAVAILABLE\n' >&2
    cmd_kc_stop || die 'project startup failed and project-only rollback failed; live state unknown'
    die 'project Compose startup failed; project-only rollback attempted'
  fi
  if ! kc_wait_ready ||
    ! kc_health "$KC_SHARED_HEALTH_URL"; then
    kc_capture_failure_logs || printf 'KC_PROJECT_DIAGNOSTIC_LOG_UNAVAILABLE\n' >&2
    cmd_kc_stop || die 'project readback failed and project-only rollback failed; live state unknown'
    die 'project readback failed; project-only rollback attempted'
  fi
  printf 'KC_PROJECT_DEPLOY_PASS project=knowledge-contract-scrutator image=%s sha=%s\n' \
    "$KC_IMAGE_ID" "$sha"
}

kc_restore_checkout() {
  local old_sha="$1" dir
  dir="$(checkout_dir knowledge-contract-scrutator)"
  require_clean_tracked_state "$dir" knowledge-contract-scrutator before-rollback
  "$GIT" -C "$dir" checkout --quiet --detach "$old_sha" || return 1
  "$GIT" -C "$dir" clean -qxdff -e node_modules || return 1
  install_env knowledge-contract-scrutator || return 1
  [[ "$(head_sha knowledge-contract-scrutator)" == "$old_sha" ]] || return 1
  require_clean_tracked_state "$dir" knowledge-contract-scrutator after-rollback
}

kc_rollback_upgrade() {
  local old_sha="$1"
  if ! (kc_restore_checkout "$old_sha"); then
    die 'project upgrade rollback checkout failed; live state unknown'
  fi
  kc_compose
  kc_select_pair || die 'project upgrade rollback image is outside the reviewed pair set; live state unknown'
  if ! "$DOCKER" "${COMPOSE_ARGV[@]}" up -d --force-recreate --no-build --no-deps scrutator ||
    ! kc_wait_ready || ! kc_health "$KC_SHARED_HEALTH_URL"; then
    kc_capture_failure_logs || printf 'KC_PROJECT_DIAGNOSTIC_LOG_UNAVAILABLE\n' >&2
    die 'project upgrade rollback failed; live state unknown'
  fi
  printf 'KC_PROJECT_UPGRADE_ROLLBACK_PASS project=knowledge-contract-scrutator sha=%s\n' "$old_sha" >&2
}

cmd_kc_upgrade() {
  local sha="$1" old_sha
  set_root_env_path knowledge-contract-scrutator
  [[ "$(stat -c '%a' -- "$ROOT_ENV_PATH")" == 600 ]] || die 'project env must be mode 0600'
  kc_compose
  old_sha="$(head_sha knowledge-contract-scrutator)" || die 'project checkout has no prior sha'
  [[ "$old_sha" != "$sha" ]] || die 'project upgrade requires a new source sha'
  kc_container_image || die 'existing project is absent, stopped or has the wrong image'
  kc_health "$KC_PROJECT_HEALTH_URL" || die 'existing project unhealthy before upgrade'
  kc_health "$KC_SHARED_HEALTH_URL" || die 'shared Scrutator unhealthy before upgrade'
  if ! (cmd_sync knowledge-contract-scrutator "$sha"); then
    kc_restore_checkout "$old_sha" || die 'project sync failed and prior checkout could not be restored'
    die 'project upgrade sync failed before recreation; prior project remains running'
  fi
  kc_compose
  if ! (
    "$DOCKER" "${COMPOSE_ARGV[@]}" config -q && kc_config_contract || exit 1
    image_ref="$("$DOCKER" "${COMPOSE_ARGV[@]}" config --images)" || exit 1
    expected_id="$(kc_pair_id_for_ref "$image_ref")" || exit 1
    image_id="$("$DOCKER" image inspect "$image_ref" --format '{{.Id}}')" || exit 1
    [[ "$image_id" == "$expected_id" ]]
  ) || ! kc_select_pair; then
    kc_restore_checkout "$old_sha" || die 'project config failed and prior checkout could not be restored'
    die 'project upgrade config or image refused before recreation; prior project remains running'
  fi
  if ! "$DOCKER" "${COMPOSE_ARGV[@]}" up -d --force-recreate --no-build --no-deps scrutator ||
    ! kc_wait_ready || ! kc_health "$KC_SHARED_HEALTH_URL"; then
    kc_capture_failure_logs || printf 'KC_PROJECT_DIAGNOSTIC_LOG_UNAVAILABLE\n' >&2
    kc_rollback_upgrade "$old_sha"
    die 'project upgrade readback failed; prior project restored'
  fi
  printf 'KC_PROJECT_UPGRADE_PASS project=knowledge-contract-scrutator image=%s old=%s sha=%s\n' \
    "$KC_IMAGE_ID" "$old_sha" "$sha"
}

usage='usage: <service> {sync <sha>|pull|build|up|ps|logs [n]|migrate|tag-rotate|tag-release|image-id|verify|rollback|promote|prune|freshness|smoke|env-get <KEY>|aggregate-readback|run-deploy|registry-login <user>|registry-logout|kc-deploy <sha>|kc-upgrade <sha>|kc-status|kc-stop}'

main() {
  [[ $# -ge 2 ]] || die "$usage"
  local svc="$1" action="$2"
  shift 2
  if [[ "$svc" == document-conversion ]]; then
    conversion_dispatch "$action" "$@"
    return
  fi
  [[ "${SUDO_USER:-}" != ci-runner-conversion ]] || die 'conversion runner is service-scoped'
  svc="$(validate_service "$svc")"
  if [[ "$svc" == knowledge-contract-scrutator ]]; then
    case "$action" in
      kc-deploy) [[ $# -eq 1 ]] || die 'kc-deploy takes one main sha'
                 cmd_kc_deploy "$(validate_sha "$1")" ;;
      kc-upgrade) [[ $# -eq 1 ]] || die 'kc-upgrade takes one main sha'
                  cmd_kc_upgrade "$(validate_sha "$1")" ;;
      kc-status) [[ $# -eq 0 ]] || die 'kc-status takes no arguments'; cmd_kc_status ;;
      kc-stop)   [[ $# -eq 0 ]] || die 'kc-stop takes no arguments'; cmd_kc_stop ;;
      *) die 'project service allows only kc-deploy, kc-upgrade, kc-status and kc-stop' ;;
    esac
    return
  fi
  # KB-CONS-02: the kc-corpus instance is deployed by sync, build, up and read-only readbacks only; it has
  # no migrate, rollback, image-tag, registry, script or environment-readback capability.
  if [[ "$svc" == kc-corpus-scrutator ]]; then
    case "$action" in
      sync|build|up|ps|logs|freshness) ;;
      *) die 'kc-corpus-scrutator allows only sync, build, up, ps, logs and freshness' ;;
    esac
  fi
  # C07: no generic actuator/registry/log capability for Prime.
  if [[ "$svc" == prime ]]; then
    case "$action" in
      sync) ;;
      prime-check|prime-arm|prime-bind|prime-rollback)
        [[ $# -eq 1 ]] || die 'Prime takes one fixed identity'
        local helper="/usr/local/lib/arcanada-compose-broker/${PRIME_TRANSACTION_SHA}.py" parent
        for parent in /usr /usr/local /usr/local/lib /usr/local/lib/arcanada-compose-broker; do
          [[ -d "$parent" && ! -L "$parent" && "$(stat -c '%U' "$parent")" == root ]] || die 'unsafe Prime parent'
          [[ $(( 8#$(stat -c '%a' "$parent") & 8#022 )) -eq 0 ]] || die 'writable Prime parent'
        done
        [[ -f "$helper" && ! -L "$helper" && "$(stat -c '%U:%G:%a' "$helper")" == root:root:600 ]] || die 'Prime helper custody'
        [[ "$(sha256sum "$helper" | cut -d' ' -f1)" == "$PRIME_TRANSACTION_SHA" ]] || die 'Prime helper source'
        exec /usr/bin/python3 -I "$helper" "${action#prime-}" "$1" ;;
      *) die 'Prime requires owned first-install contract; generic activation refused' ;;
    esac
  fi
  # A future admitted Billing row may use only the protected transaction.
  # There is deliberately no Billing service row in this preparation change.
  if [[ "$svc" == billing-arcana ]]; then
    case "$action" in
      atomic-check|atomic-deploy|atomic-recover) ;;
      *) die 'Billing requires its protected atomic transaction' ;;
    esac
  fi
  # B1 Check (2): custodium-arcana allows only deploy/status verbs; logs, inspect/freshness, smoke, env-get refused.
  if [[ "$svc" == custodium-arcana ]]; then
    case "$action" in
      sync|build|up|ps) ;;
      *) die 'custodium-arcana allows only sync, build, up and ps' ;;
    esac
  fi
  case "$action" in
    atomic-check|atomic-deploy|atomic-recover)
                  [[ "$svc" == billing-arcana && $# -eq 1 ]] || die 'Billing transaction takes one fixed argument'
                  local helper="/usr/local/lib/arcanada-compose-broker/${BILLING_TRANSACTION_SHA}.py" verb parent
                  for parent in /usr /usr/local /usr/local/lib /usr/local/lib/arcanada-compose-broker; do
                    [[ -d "$parent" && ! -L "$parent" && "$(stat -c '%U' "$parent")" == root ]] || die 'unsafe transaction parent'
                    [[ $(( 8#$(stat -c '%a' "$parent") & 8#022 )) -eq 0 ]] || die 'writable transaction parent'
                  done
                  [[ -f "$helper" && ! -L "$helper" ]] || die 'reviewed transaction helper missing'
                  [[ "$(stat -c '%U:%G:%a' "$helper")" == root:root:600 ]] || die 'unsafe transaction helper'
                  [[ "$(sha256sum "$helper" | cut -d' ' -f1)" == "$BILLING_TRANSACTION_SHA" ]] || die 'transaction helper source mismatch'
                  if [[ "$action" == atomic-check || "$action" == atomic-deploy ]]; then
                    validate_sha "$1" >/dev/null; verb="${action#atomic-}"
                  else
                    [[ "$1" =~ ^[0-9a-f]{32}$ ]] || die 'invalid recovery receipt'; verb=recover
                  fi
                  exec /usr/bin/python3 -I "$helper" "$verb" "$1"
                  ;;
    sync)         [[ $# -eq 1 ]] || die 'sync takes exactly one sha'; cmd_sync "$svc" "$(validate_sha "$1")" ;;
    pull)         [[ $# -eq 0 ]] || die 'pull takes no arguments'; cmd_pull "$svc" ;;
    build)        [[ $# -eq 0 ]] || die 'build takes no arguments'; cmd_build "$svc" ;;
    up)           [[ $# -eq 0 ]] || die 'up takes no arguments'; cmd_up "$svc" ;;
    ps)           [[ $# -eq 0 ]] || die 'ps takes no arguments'; cmd_ps "$svc" ;;
    logs)         [[ $# -le 1 ]] || die 'logs takes at most one tail count'; cmd_logs "$svc" "${1:-100}" ;;
    migrate)      [[ $# -eq 0 ]] || die 'migrate takes no arguments'; cmd_migrate "$svc" ;;
    tag-rotate)   [[ $# -eq 0 ]] || die 'tag-rotate takes no arguments'; cmd_tag_rotate "$svc" ;;
    tag-release)  [[ $# -eq 0 ]] || die 'tag-release takes no arguments'; cmd_tag_release "$svc" ;;
    image-id)     [[ $# -eq 0 ]] || die 'image-id takes no arguments'; cmd_image_id "$svc" ;;
    verify)       [[ $# -eq 0 ]] || die 'verify takes no arguments'; cmd_verify "$svc" ;;
    rollback)     [[ $# -eq 0 ]] || die 'rollback takes no arguments'; cmd_rollback "$svc" ;;
    promote)      [[ $# -eq 0 ]] || die 'promote takes no arguments'; cmd_promote "$svc" ;;
    prune)        [[ $# -eq 0 ]] || die 'prune takes no arguments'; cmd_prune "$svc" ;;
    freshness)    [[ $# -eq 0 ]] || die 'freshness takes no arguments'; cmd_freshness "$svc" ;;
    smoke)        [[ $# -eq 0 ]] || die 'smoke takes no arguments'; cmd_smoke "$svc" ;;
    env-get)      [[ $# -eq 1 ]] || die 'env-get takes exactly one key'; cmd_env_get "$svc" "$1" ;;
    aggregate-readback)
                  [[ $# -eq 0 ]] || die 'aggregate-readback takes no arguments'
                  cmd_aggregate_readback "$svc"
                  ;;
    run-deploy)   [[ $# -eq 0 ]] || die 'run-deploy takes no arguments'; cmd_run_deploy "$svc" ;;
    registry-login)
                  [[ $# -eq 1 ]] || die 'registry-login takes exactly one username'
                  cmd_registry_login "$svc" "$1"
                  ;;
    registry-logout)
                  [[ $# -eq 0 ]] || die 'registry-logout takes no arguments'
                  cmd_registry_logout "$svc"
                  ;;
    *)            die "unknown action: $action" ;;
  esac
}
main "$@"
