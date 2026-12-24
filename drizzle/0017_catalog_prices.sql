-- TCGplayer's market price for the whole catalog, copied once a day from the
-- files https://tcgcsv.com publishes. `tcgplayer_groups` remembers which of our
-- sets each TCGplayer group is and which product is which card, so a daily run
-- reads only the small price files.

CREATE TABLE IF NOT EXISTS "tcgplayer_groups" (
  "group_id" integer PRIMARY KEY NOT NULL,
  "category_id" integer NOT NULL,
  "name" text NOT NULL,
  "set_id" text,
  "products" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "products_at" timestamptz,
  "prices_as_of" timestamptz
);
ALTER TABLE "tcgplayer_groups" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS "catalog_prices" (
  "slug" text PRIMARY KEY NOT NULL,
  "product_id" integer NOT NULL,
  "group_id" integer NOT NULL,
  "prices" jsonb NOT NULL,
  "as_of" timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS "catalog_prices_group_idx" ON "catalog_prices" ("group_id");
ALTER TABLE "catalog_prices" ENABLE ROW LEVEL SECURITY;
