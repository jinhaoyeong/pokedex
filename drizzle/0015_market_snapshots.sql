-- Market crawler snapshots for the deployed app, copied from the crawling
-- machine by `npm run crawl:publish`. Row level security with no policy keeps
-- the table off Supabase's public API; the app reads it as the table owner.

CREATE TABLE IF NOT EXISTS "market_snapshots" (
  "slug" text PRIMARY KEY NOT NULL,
  "catalog_slug" text,
  "language_code" text NOT NULL,
  "momentum_score" double precision DEFAULT 0 NOT NULL,
  "card_json" jsonb NOT NULL,
  "market_json" jsonb,
  "price_as_of" timestamptz,
  "psa_json" jsonb,
  "psa_fetched_at" timestamptz,
  "updated_at" timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS "market_snapshots_catalog_slug_idx" ON "market_snapshots" USING btree ("catalog_slug");
CREATE INDEX IF NOT EXISTS "market_snapshots_momentum_idx" ON "market_snapshots" USING btree ("momentum_score");
CREATE INDEX IF NOT EXISTS "market_snapshots_updated_idx" ON "market_snapshots" USING btree ("updated_at");
ALTER TABLE "market_snapshots" ENABLE ROW LEVEL SECURITY;
