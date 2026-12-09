-- C312 (F2a/F2b) — separate monetary hold release from durable dispatch-uncertain tombstone.
-- Additive, zero-downtime migration: adds nullable dispatch_boundary_crossed_at on
-- request_intent and creates dispatch_uncertain_tombstone keyed by (api_key_id, intent_key).

ALTER TABLE "request_intent"
  ADD COLUMN "dispatch_boundary_crossed_at" TIMESTAMP(3);

CREATE TABLE "dispatch_uncertain_tombstone" (
  "api_key_id" TEXT NOT NULL,
  "intent_key" TEXT NOT NULL,
  "intent_id" TEXT NOT NULL,
  "payload_fingerprint" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "connector" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "dispatch_uncertain_tombstone_pkey" PRIMARY KEY ("api_key_id", "intent_key")
);

CREATE INDEX "dispatch_uncertain_tombstone_intent_id_idx"
  ON "dispatch_uncertain_tombstone"("intent_id");

ALTER TABLE "dispatch_uncertain_tombstone"
  ADD CONSTRAINT "dispatch_uncertain_tombstone_api_key_id_fkey"
  FOREIGN KEY ("api_key_id") REFERENCES "ApiKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;
