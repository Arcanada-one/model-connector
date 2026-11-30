# Model Connector production releases

The push workflow starts deployment only when `MODEL_CONNECTOR_AUTO_DEPLOY_ENABLED`
equals `true`. Leave it unset until the installed Compose broker, production
runner permissions, predecessor image and SHA, and recovery have been qualified.
The manually dispatched digest workflow verifies registry identity only.

The workflow checks live main before calling `model-connector deploy-current <sha>`.
The broker reads the public origin under its release lock before preparation and
again immediately before changing the running containers. A valid superseded
request skips cutover. A missing or malformed response fails the operation.

The broker retains both serving image IDs, the predecessor revision and its
protected runtime environment before building. It recreates the two fixed
services without fetching new images during cutover. Success requires matching
running images, the exact SHA from loopback health, verification of Prisma
migration state, and the required runtime settings. An interrupted or unverified
release retains a root-owned pending record and prevents further deployments.

A release changing tracked migrations requires a rehearsal on disposable data
showing the predecessor still works against the migrated schema. After review,
the operator records the verified predecessor and candidate SHA on one line in
the root-owned mode-0600 `migration-approved` file under the broker's
`.model-connector-release` state directory. A failed or interrupted migration
leaves the schema state uncertain. Establish compatibility before removing
the schema-uncertain marker or attempting restoration. Recover only with the
direct-root `model-connector recover-current` operation. It restores the
captured images and checkout without building or pulling. Before clearing the
pending record, it verifies the running IDs, served SHA and runtime settings,
requires Prisma migration status to succeed in the restored predecessor, and
checks the running IDs and SHA again. A failed schema check keeps the pending
record even if the image and liveness checks pass. This applies to automatic
and direct-root recovery, including after an approved migration.

Keep the enable variable off until the exact installed broker has been
verified with an authorized rehearsal. Record the deployment SHA, image IDs,
health readback and recovery disposition with the corresponding run.
