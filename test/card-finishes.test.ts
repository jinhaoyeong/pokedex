import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  attachFinishMarketsToCard,
  finishSlug,
  isInherentHoloPrint,
  shouldShowFinishSwitcher,
  showCardFinish,
  splitFinishSlug,
} from "../src/lib/card-finish";
import { marketOfKnownFinish, withKnownFinishes, type CatalogPrice } from "../src/lib/market/catalog-market";
import { crawlCard, type CrawlSources } from "../src/lib/market/market-crawler.server";
import type { CrawlTarget } from "../src/lib/market/market-snapshot";
import { applyMarketSnapshotToCard } from "../src/lib/market/market-snapshot-overlay.server";
import {
  openMarketSnapshotDb,
  readMomentumSnapshots,
  readSnapshots,
} from "../src/lib/market/market-snapshot-store.server";
import { buildPriceComparison, priceAtGrade } from "../src/lib/market/price-comparison";
import type { TcgdexCardResponse } from "../src/lib/pokemon-tcg/api-types";
import type { CardFinishId, TcgCard } from "../src/types/pokemon";

const NOW = Date.now();
const TODAY = new Date(NOW - 3_600_000).toISOString();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-finishes-"));
process.env.MARKET_SNAPSHOT_DB_PATH = path.join(dir, "snapshots.sqlite");
const db = openMarketSnapshotDb();
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function daily(prices: Partial<Record<CardFinishId, number>>, asOf = TODAY): CatalogPrice {
  return {
    productId: 7,
    asOf,
    prices: Object.fromEntries(Object.entries(prices).map(([finish, usd]) => [finish, { usd }])),
  };
}

/** What the catalog alone knows, with the finishes guessed from the rarity. */
function guessed(rarity: string, overrides: Partial<TcgCard> = {}): TcgCard {
  return attachFinishMarketsToCard({
    id: "ecard1-55",
    slug: "ecard1-55",
    language: "en",
    name: "Mew",
    rarity,
    setId: "ecard1",
    setCode: "ECARD1",
    setName: "Expedition Base Set",
    collectorNumber: "55",
    marketPriceUsd: 0,
    psaPopulation: { status: "pending", totalCertified: null, grades: [], source: "", fetchedAt: null, note: "" },
    gradedPrices: [],
    priceHistory: [],
    recentSales: [],
    sources: [],
    ...overrides,
  } as unknown as TcgCard);
}

const listed = (card: TcgCard) => card.finishMarkets?.map((market) => [market.id, market.ungradedUsd]);

test("a plain Rare is what it is sold as, not a holo", () => {
  const sold = daily({ normal: 195.26, reverseHolofoil: 201.89 });
  const mew = withKnownFinishes({ ...guessed("Rare"), finish: "holofoil" }, { daily: sold });
  assert.equal(mew.finish, "normal");
  assert.deepEqual(listed(mew), [["normal", 195.26], ["reverseHolofoil", 201.89]]);
  assert.equal(shouldShowFinishSwitcher(mew), true);
  assert.equal(marketOfKnownFinish(sold, mew)?.priceUsd, 195.26);

  // Modern sets print the same rarity with foil only.
  const modern = withKnownFinishes(guessed("Rare"), { daily: daily({ holofoil: 1, reverseHolofoil: 2 }) });
  assert.equal(modern.finish, "holofoil");
});

test("a card sold in all three finishes offers all three, and a Rare Holo opens on its holo", () => {
  const sold = daily({ normal: 1, holofoil: 5, reverseHolofoil: 9 });
  const holo = withKnownFinishes(guessed("Rare Holo"), { daily: sold });
  assert.deepEqual(listed(holo), [["normal", 1], ["holofoil", 5], ["reverseHolofoil", 9]]);
  assert.equal(holo.finish, "holofoil");
  assert.equal(withKnownFinishes(guessed("Uncommon"), { daily: sold }).finish, "normal");
});

test("cards that only come one way have no finish to choose, whatever a catalog calls them", () => {
  for (const rarity of [
    "SAR", "SIR", "FA", "AR", "UR", "SR", "HR", "RR", "Special Illustration Rare", "Illustration Rare",
    "Ultra Rare", "Rare Ultra", "Rare Secret", "Rare Rainbow", "Rare Shiny", "Double Rare", "Hyper Rare",
    "ACE SPEC Rare", "Radiant Rare", "Trainer Gallery Rare Holo", "Rare Holo GX", "Art Rare", "Special Art Rare",
  ]) {
    assert.equal(isInherentHoloPrint(rarity, "Mew"), true, rarity);
    const card = withKnownFinishes(guessed(rarity), { daily: daily({ normal: 248 }) });
    // Some marketplaces file them as "Normal". It is still the one foil print.
    assert.deepEqual(listed(card), [["holofoil", 248]], rarity);
    assert.equal(marketOfKnownFinish(daily({ normal: 248 }), card)?.priceUsd, 248, rarity);
    assert.equal(shouldShowFinishSwitcher(card), false, rarity);
  }
  for (const rarity of ["Common", "Uncommon", "Rare", "Rare Holo", "Holo Rare", "Promo", "", "None"]) {
    assert.equal(isInherentHoloPrint(rarity, "Mew"), false, rarity);
  }
  assert.equal(isInherentHoloPrint("Uncommon", "Mega Turbo"), false);
  assert.equal(isInherentHoloPrint("", "Charizard ex"), true);
});

test("finishes nobody confirmed are not offered", () => {
  const card = withKnownFinishes(guessed(""), {});
  assert.equal(card.finishMarkets?.length, 1);
  assert.equal(shouldShowFinishSwitcher(card), false);

  // An old price still says how the card is sold, but not what it costs.
  const old = daily({ normal: 1, reverseHolofoil: 2 }, new Date(NOW - 60 * 86_400_000).toISOString());
  const known = withKnownFinishes(guessed("Common"), { daily: old });
  assert.deepEqual(listed(known), [["normal", 0], ["reverseHolofoil", 0]]);
});

test("a 1st Edition is only called holo when the card is one", () => {
  const jungle = { id: "base2-20", slug: "base2-20", setId: "base2", setName: "Jungle" };
  const plain = withKnownFinishes(guessed("Rare", jungle), {
    daily: daily({ normal: 4, firstEditionHolofoil: 20 }),
  });
  assert.deepEqual(listed(plain), [["normal", 4], ["firstEditionNormal", 20]]);
  const holo = withKnownFinishes(guessed("Rare Holo", jungle), {
    daily: daily({ unlimitedHolofoil: 40, firstEditionHolofoil: 200 }),
  });
  assert.deepEqual(listed(holo), [["holofoil", 40], ["firstEditionHolofoil", 200]]);
  assert.equal(marketOfKnownFinish(daily({ unlimitedHolofoil: 40 }), holo)?.priceUsd, 40);

  // An English card never opens on the price of its 1st Edition.
  const only = withKnownFinishes(guessed("Rare Holo", jungle), { daily: daily({ firstEditionHolofoil: 200 }) });
  assert.equal(only.finish, "holofoil");
  assert.equal(only.finishMarkets?.[0].ungradedUsd, 0);
});

test("each finish keeps its own stored name", () => {
  assert.equal(finishSlug("ecard1-55", "reverseHolofoil"), "ecard1-55-reverse-holo");
  assert.equal(finishSlug("base1-4-1st-edition", "firstEditionHolofoil"), "base1-4-1st-edition");
  assert.equal(finishSlug("ecard1-55", "normal"), "ecard1-55");
  assert.deepEqual(splitFinishSlug("ja--e1-1-reverse-holo"), { slug: "ja--e1-1", finish: "reverseHolofoil" });
  assert.deepEqual(splitFinishSlug("ecard1-55"), { slug: "ecard1-55", finish: null });
});

const target: CrawlTarget = {
  slug: "ecard1-55", cardId: "ecard1-55", language: "en", setId: "ecard1", collectorNumber: "55",
  printedTotal: 165, name: "Mew", rarity: "Rare", supertype: "Pokémon", imageUrl: "https://x.test/mew.png",
  releaseYear: 2002,
};

function sources(grade: number, total: number): CrawlSources {
  const card = {
    id: "ecard1-55", localId: "55", name: "Mew", rarity: "Rare",
    variants: { normal: true, reverse: true, holo: true },
    set: { id: "ecard1", name: "Expedition Base Set", cardCount: { official: 165, total: 165 } },
    pricing: {
      tcgplayer: {
        unit: "USD", updated: TODAY,
        normal: { marketPrice: 195.26 }, "reverse-holofoil": { marketPrice: 201.89 },
      },
      cardmarket: { updated: TODAY, trend: 185, avg1: 190, avg7: 150, avg30: 150 },
    },
  } as unknown as TcgdexCardResponse;
  return {
    fetchCatalogCard: async () => card,
    fetchPsa: async () => ({
      status: "ok",
      gradedPrices: [{ grade: "PSA 10", value: grade, populationCount: 0, service: "PSA", source: "PokeInvest" }],
      population: {
        status: "verified", totalCertified: total, grades: [], source: "PokeInvest", fetchedAt: TODAY, note: "",
      },
    }),
  };
}

test("stored grades reach a page that guessed the wrong finish, and every finish gets its own", async () => {
  await crawlCard(db, target, sources(2230, 773), NOW);
  await crawlCard(db, { ...target, finish: "reverseHolofoil" }, sources(5000, 90), NOW);

  const page = await applyMarketSnapshotToCard({ ...guessed("Rare"), finish: "holofoil" });
  const psa10 = (card: TcgCard) => card.gradedPrices.find((price) => price.grade === "PSA 10")?.value;
  assert.equal(page.finish, "normal");
  assert.equal(page.marketPriceUsd, 195.26);
  assert.equal(psa10(page), 2230);
  assert.equal(page.psaPopulation.totalCertified, 773);

  const reverse = showCardFinish(page, "reverseHolofoil");
  assert.equal(reverse.finish, "reverseHolofoil");
  assert.equal(reverse.marketPriceUsd, 201.89);
  assert.equal(psa10(reverse), 5000);
  assert.equal(reverse.psaPopulation.totalCertified, 90);
  assert.deepEqual(reverse.marketQuotes?.map((quote) => [quote.source, quote.priceUsd]), [["TCGplayer", 201.89]]);

  // Choosing it and going back changes nothing on the card itself.
  assert.equal(psa10(showCardFinish(page, "normal")), 2230);
  assert.equal(psa10(showCardFinish(page, page.finish!)), 2230);
});

test("a finish's own row is never mistaken for the card, on the landing or anywhere else", async () => {
  await crawlCard(db, target, sources(2230, 773), NOW);
  await crawlCard(db, { ...target, finish: "reverseHolofoil" }, sources(5000, 90), NOW);
  assert.equal(readSnapshots(["ecard1-55"]).get("ecard1-55")?.card.finish, "normal");
  assert.equal(readSnapshots(["ecard1-55-reverse-holo"]).get("ecard1-55-reverse-holo")?.market?.priceUsd, 201.89);
  assert.deepEqual(
    readMomentumSnapshots("all", 10, NOW).map(({ card }) => card.slug),
    ["ecard1-55"],
  );
});

test("what sellers ask for a finish that no longer sells is called an asking price", async () => {
  await crawlCard(db, target, sources(2230, 773), NOW);
  const sold = daily({ normal: 195.26 });
  const page = await applyMarketSnapshotToCard(guessed("Rare"), readSnapshots(["ecard1-55"]), sold);
  const reverse = showCardFinish(page, "reverseHolofoil");
  assert.equal(reverse.marketPriceUsd, 201.89);
  assert.match(priceAtGrade(reverse, "Ungraded")?.note ?? "", /^TCGplayer · Asking price, no recent sale/);
  assert.deepEqual(
    buildPriceComparison(reverse, [], "Ungraded").quotes.map((quote) => [quote.source, quote.basis]),
    [["TCGplayer", "asking"]],
  );
  assert.match(priceAtGrade(page, "Ungraded")?.note ?? "", /Market price/);
});
