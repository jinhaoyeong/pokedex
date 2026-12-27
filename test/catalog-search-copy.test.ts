import assert from "node:assert/strict";
import test from "node:test";

import { isCopyOutdated, packCatalog, unpackCatalog } from "@/lib/catalog-search-copy";

const HOUR = 60 * 60 * 1000;

test("a saved catalog comes back as it was", async () => {
  const copy = {
    rows: [
      { slug: "base1-4", name: "Charizard", printedTotal: 102, imageUrl: "a.png", value: 350.5 },
      { slug: "ja--S6a-094", name: "ブラッキーVMAX", printedTotal: null, imageUrl: null, value: 0 },
    ],
    sets: [{ setId: "base1", name: "Base", total: 102 }],
  };
  assert.deepEqual(await unpackCatalog(await packCatalog(copy)), copy);
});

test("a field only some cards have is empty on the others", async () => {
  const packed = await packCatalog({ rows: [{ slug: "a" }, { slug: "b", rarity: "Rare" }], sets: [] });
  assert.deepEqual((await unpackCatalog(packed))?.rows, [
    { slug: "a", rarity: null },
    { slug: "b", rarity: "Rare" },
  ]);
});

test("a damaged, empty or missing copy is not used", async () => {
  const packed = await packCatalog({ rows: [{ slug: "a" }], sets: [] });
  assert.equal(await unpackCatalog(packed.slice(0, 20)), null);
  assert.equal(await unpackCatalog(await packCatalog({ rows: [], sets: [] })), null);
  assert.equal(await unpackCatalog(undefined), null);
  assert.equal(await unpackCatalog({}), null);
});

test("a copy is replaced after a new version of the site, or when the daily sync stopped", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  assert.ok(!isCopyOutdated(now - 25 * HOUR, 0, now), "saved by yesterday's sync");
  assert.ok(isCopyOutdated(now - 40 * HOUR, 0, now));
  assert.ok(isCopyOutdated(now - 2 * HOUR, now - HOUR, now), "older than the site");
  assert.ok(!isCopyOutdated(now - HOUR, now - 2 * HOUR, now));
});
