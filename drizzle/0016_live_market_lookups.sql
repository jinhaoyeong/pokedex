-- Live price lookups from the deployed app. `psa_checked_at` says when a slab
-- source last answered for a card, even if it had nothing, so an unlisted card is
-- not looked up on every view. `market_lookup_usage` is one shared count of the
-- requests all server instances made today, to stay inside the source's limits.

ALTER TABLE "market_snapshots" ADD COLUMN IF NOT EXISTS "psa_checked_at" timestamptz;
UPDATE "market_snapshots" SET "psa_checked_at" = "psa_fetched_at"
  WHERE "psa_checked_at" IS NULL AND "psa_fetched_at" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "market_lookup_usage" (
  "kind" text NOT NULL,
  "day" date NOT NULL,
  "used" integer DEFAULT 0 NOT NULL,
  "paused_until" timestamptz,
  CONSTRAINT "market_lookup_usage_kind_day_pk" PRIMARY KEY ("kind", "day")
);
ALTER TABLE "market_lookup_usage" ENABLE ROW LEVEL SECURITY;
