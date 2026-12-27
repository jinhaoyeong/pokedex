import assert from "node:assert/strict";
import test from "node:test";

import {
  marketCompleteness,
  mergeCatalogCard,
  withLookedUpMarket,
  withoutSlabMarket,
} from "../src/lib/card-detail-catalog-merge";
import { showCardFinish } from "../src/lib/card-finish";
import {
  hasStoredMarketPrice,
  lookupMayReplacePrice,
  STORED_PRICE_METHODOLOGY,
} from "../src/lib/market/stored-price";
import type { TcgCard } from "../src/types/pokemon";

/** A card the way the page receives it: a stored raw price, PSA rows and a census. */
function storedCard(overrides: Partial<TcgCard> = {}): TcgCard {
  return {
    id: "sv08.5-161",
    slug: "sv08.5-161",
    language: "en",
    languageLabel: "English",
    name: "Umbreon ex",
    collectorNumber: "161",
    rarity: "Special Illustration Rare",
    supertype: "Pokemon",
    hp: "280",
    types: ["Darkness"],
    setId: "sv08.5",
    setCode: "PRE",
    setName: "Prismatic Evolutions",
    image: "https://assets.tcgdex.net/en/sv/sv08.5/161/high.webp",
    artist: "",
    finish: "holofoil",
    finishMarkets: [{ id: "holofoil", label: "Holo", shortLabel: "Holo", ungradedUsd: 1000 }],
    marketPriceUsd: 1000,
    psaPopulation: {
      status: "verified",
      totalCertified: 900,
      grades: [{ grade: "PSA 10", count: 700 }],
      source: "PokeInvest",
      fetchedAt: "2026-12-23T00:00:00.000Z",
      note: "",
    },
    portfolioDefaultQuantity: 1,
    priceHistory: [],
    gradedPrices: [
      { grade: "Ungraded", value: 1000 },
      { grade: "PSA 10", value: 3950, source: "PokeInvest", evidenceType: "guide_snapshot" },
      { grade: "BGS 9.5", value: 2100, source: "PokeInvest", evidenceType: "guide_snapshot" },
    ],
    recentSales: [],
    priceConsensus: {
      finalEstimateUsd: 1000,
      confidence: "medium",
      confidenceScore: 0.64,
      sourceCount: 1,
      sampleCount: 0,
      methodology: STORED_PRICE_METHODOLOGY,
      sources: [],
    },
    sources: [],
    ...overrides,
  } as TcgCard;
}

/** The same print with nothing but a raw price, as a slow database read leaves it. */
function rawOnly(overrides: Partial<TcgCard> = {}) {
  return withoutSlabMarket(storedCard({ priceConsensus: undefined, ...overrides }));
}

const grades = (card: TcgCard) => card.gradedPrices.map((price) => price.grade);

test("a card shown in its own finish keeps every stored grade", () => {
  const card = storedCard();
  const shown = showCardFinish(card, "holofoil");
  assert.deepEqual(grades(shown), ["Ungraded", "PSA 10", "BGS 9.5"]);
  assert.equal(shown.psaPopulation.totalCertified, 900);
  assert.equal(shown.priceConsensus?.confidenceScore, 0.64);

  // A card with no finish on record is shown in its usual one, which is the same print.
  const unnamed = showCardFinish({ ...card, finish: undefined }, "holofoil");
  assert.equal(unnamed.finish, "holofoil");
  assert.deepEqual(grades(unnamed), grades(card));
});

test("another finish never borrows the stored grades", () => {
  const card = storedCard({
    finishMarkets: [
      { id: "holofoil", label: "Holo", shortLabel: "Holo", ungradedUsd: 1000 },
      { id: "reverseHolofoil", label: "Reverse", shortLabel: "Reverse", ungradedUsd: 12 },
    ],
  });
  const reverse = showCardFinish(card, "reverseHolofoil");
  assert.deepEqual(grades(reverse), ["Ungraded"]);
  assert.equal(reverse.marketPriceUsd, 12);
  assert.equal(reverse.psaPopulation.totalCertified, null);

  // The price on this card belongs to the Unlimited print.
  const firstEdition = showCardFinish(
    storedCard({
      finish: "firstEditionHolofoil",
      finishMarkets: [
        { id: "firstEditionHolofoil", label: "1st Ed", shortLabel: "1st Ed", ungradedUsd: 0 },
      ],
    }),
    "firstEditionHolofoil",
  );
  assert.deepEqual(grades(firstEdition), ["Ungraded"]);
  assert.equal(firstEdition.marketPriceUsd, 0);
});

test("a later card answer adds facts without touching the prices on screen", () => {
  const current = storedCard();
  const older = rawOnly({ marketPriceUsd: 870, stage: "Stage 1", dexIds: [197] });

  const merged = mergeCatalogCard(current, older);
  assert.equal(merged.stage, "Stage 1");
  assert.equal(merged.marketPriceUsd, 1000);
  assert.deepEqual(grades(merged), grades(current));
  assert.equal(merged.psaPopulation.totalCertified, 900);

  assert.equal(mergeCatalogCard(current, storedCard()), current);
});

test("a first live lookup always supplies the prices, and never takes facts away", () => {
  const onPage = rawOnly({ stage: "Stage 1", dexIds: [197], marketPriceUsd: 870 });
  const merged = withLookedUpMarket(onPage, storedCard({ stage: undefined, dexIds: undefined }));
  assert.equal(merged.stage, "Stage 1");
  assert.equal(merged.marketPriceUsd, 1000);
  assert.deepEqual(grades(merged), grades(storedCard()));

  const complete = storedCard({ stage: "Stage 1", dexIds: [197] });
  assert.equal(withLookedUpMarket(rawOnly({ stage: undefined, dexIds: undefined }), complete), complete);
});

test("a page that missed the stored prices takes them from the later answer", () => {
  const missed = rawOnly({ stage: "Stage 1", dexIds: [197] });
  assert.ok(marketCompleteness(storedCard()) > marketCompleteness(missed));

  const merged = mergeCatalogCard(missed, storedCard());
  assert.equal(merged.stage, "Stage 1");
  assert.deepEqual(grades(merged), ["Ungraded", "PSA 10", "BGS 9.5"]);
  assert.equal(merged.psaPopulation.totalCertified, 900);
});

test("a slow price lookup fills a gap but never replaces a stored price", () => {
  const guide = {
    primaryProvider: "pricecharting-api",
    ungradedUsd: 940,
    confidenceScore: 0.8,
    results: [
      { provider: "pricecharting-api", ungradedUsd: 940, evidenceType: "guide_snapshot" as const },
    ],
  };
  const catalog = {
    primaryProvider: "tcgdex",
    ungradedUsd: 990,
    confidenceScore: 0.5,
    results: [{ provider: "tcgdex", ungradedUsd: 990, evidenceType: "catalog" as const }],
  };

  assert.equal(hasStoredMarketPrice(storedCard()), true);
  assert.equal(hasStoredMarketPrice(rawOnly()), false);
  assert.equal(lookupMayReplacePrice({ headlineUsd: 1000, stored: true }, guide), false);
  assert.equal(lookupMayReplacePrice({ headlineUsd: 1000, stored: false }, guide), true);
  assert.equal(lookupMayReplacePrice({ headlineUsd: 1000, stored: false }, catalog), false);
  assert.equal(lookupMayReplacePrice({ headlineUsd: 0, stored: false }, catalog), true);
});
