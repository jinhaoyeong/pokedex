import assert from "node:assert/strict";
import test from "node:test";

import { catalogAsks, isOnlyFirstEdition, marketFromCatalogPrice, withCatalogHistory } from "../src/lib/market/catalog-market";
import { ASKING_PRICE_NOTE } from "../src/lib/market/market-price-note";
import { buildPriceComparison, marketplaceQuotes, priceAtGrade } from "../src/lib/market/price-comparison";
import { extractTrustedCatalogRawPrices } from "../src/lib/market/slab-estimate-v1";
import {
  cardsOfTcgplayerGroup,
  groupSetCode,
  indexPrints,
  matchTcgplayerGroup,
  readTcgplayerAsks,
  readTcgplayerPrices,
  type TcgplayerProduct,
} from "../src/lib/market/tcgplayer-catalog";
import type { GradedPrice, MarketQuote, SaleRecord } from "../src/types/pokemon";

const NOW = Date.parse("2026-12-25T00:00:00Z");
const today = new Date(NOW).toISOString();

const price = (grade: string, value: number, extra: Partial<GradedPrice> = {}) =>
  ({ grade, value, populationCount: 0, evidenceType: "guide_snapshot", ...extra }) as GradedPrice;
const quote = (source: string, priceUsd: number, extra: Partial<MarketQuote> = {}): MarketQuote => ({
  source,
  grade: "Ungraded",
  priceUsd,
  basis: "market",
  asOf: today,
  ...extra,
});

test("each source is compared once per grade, cheapest first", () => {
  const card = {
    gradedPrices: [
      price("Ungraded", 100, { source: "TCGPlayer market price via TCGdex" }),
      price("PSA 10", 900, { evidenceType: "estimate" }),
      price("PSA 9", 300, { evidenceType: "estimate" }),
    ],
    marketQuotes: [
      quote("TCGplayer", 100),
      quote("Cardmarket", 90),
      quote("eBay", 850, { grade: "PSA 10", basis: "sales", saleCount: 12 }),
      quote("Goldin", 990, { grade: "PSA 10", basis: "sales", saleCount: 2 }),
    ],
  };
  const raw = buildPriceComparison(card, [], "Ungraded");
  assert.deepEqual(raw.quotes.map((entry) => [entry.source, entry.priceUsd]), [["Cardmarket", 90], ["TCGplayer", 100]]);

  const ten = buildPriceComparison(card, [], "PSA 10");
  assert.deepEqual(ten.quotes.map((entry) => entry.source), ["eBay", "Goldin"]);
  assert.equal(ten.estimateUsd, null, "an estimate never stands beside real prices");

  const nine = buildPriceComparison(card, [], "PSA 9");
  assert.deepEqual([nine.quotes.length, nine.estimateUsd], [0, 300]);
});

test("a grade has one price: a real one if any source has it, else the estimate", () => {
  const card = {
    marketPriceUsd: 100,
    gradedPrices: [
      price("PSA 10", 900, { source: "PokeInvest", saleCount: 8, lastSoldAt: "2026-11-29" }),
      price("PSA 9", 300, { evidenceType: "estimate" }),
      price("PSA 8", 200, { evidenceType: "estimate" }),
      price("TAG 7", 60, { source: "PokeInvest", saleCount: 2, warning: "Latest sale only, too few for a median." }),
    ],
    marketQuotes: [
      quote("Cardmarket", 90),
      quote("eBay", 280, { grade: "PSA 9", basis: "sales", saleCount: 3, asOf: "2026-12-20" }),
      quote("Goldin", 310, { grade: "PSA 9", basis: "sales", saleCount: 1 }),
    ],
  };
  const at = (grade: string) => {
    const found = priceAtGrade(card, grade);
    return found && [found.amountUsd, found.note, found.isEstimate];
  };
  assert.deepEqual(at("PSA 10"), [900, "PokeInvest · Median of 8 sales · Nov 29, 2026", false]);
  assert.deepEqual(at("PSA 9"), [280, "eBay · Median of 3 sales · Dec 20, 2026", false]);
  assert.deepEqual(at("TAG 7"), [60, "PokeInvest · Latest sale only, too few for a median", false]);
  assert.deepEqual([at("PSA 8")?.[0], at("PSA 8")?.[2]], [200, true]);
  assert.deepEqual(at("Ungraded")?.[0], 100, "the raw price is the page's own headline");
  assert.equal(at("PSA 1"), null);
});

test("a marketplace's price is the median of what sold there", () => {
  const sale = (source: string, amount: number, date: string) =>
    ({ source, condition: "PSA 10", price: amount, date }) as SaleRecord;
  assert.deepEqual(
    marketplaceQuotes([sale("eBay", 100, "2026-12-01"), sale("eBay", 900, "2026-12-03"), sale("eBay", 120, "2026-12-02"), sale("Goldin", 150, "2026-12-01")]),
    [
      { source: "eBay", grade: "PSA 10", priceUsd: 120, basis: "sales", saleCount: 3, asOf: "2026-12-03" },
      { source: "Goldin", grade: "PSA 10", priceUsd: 150, basis: "sales", saleCount: 1, asOf: "2026-12-01" },
    ],
  );
});

test("the daily price gives a week's move from its own history, and nothing once it is old", () => {
  let stored = null as Parameters<typeof withCatalogHistory>[2];
  for (let day = 7; day >= 0; day -= 1) {
    const asOf = new Date(NOW - day * 86_400_000).toISOString();
    stored = { asOf, prices: withCatalogHistory({ holofoil: day ? 100 : 110 }, asOf, stored) };
  }
  const card = { rarity: "Ultra Rare", name: "Mew ex", marketPriceUsd: 0 };
  const daily = { productId: 7, ...stored! };
  const market = marketFromCatalogPrice(daily, card, NOW);
  assert.deepEqual([market?.priceUsd, market?.finish, Math.round((market?.weekMove?.percent ?? 0) * 100)], [110, "holofoil", 10]);
  assert.equal(market?.quotes?.[0].source, "TCGplayer");
  assert.equal(marketFromCatalogPrice(daily, { ...card, finish: "reverseHolofoil", marketPriceUsd: 5 }, NOW), null);
  assert.equal(marketFromCatalogPrice(daily, card, NOW + 60 * 86_400_000), null);
});

test("an old set's unlimited holo is the catalog's holo, and never its 1st Edition", () => {
  const prices = { unlimitedHolofoil: { usd: 40 }, firstEditionHolofoil: { usd: 150 } };
  const priced = (finish: "holofoil" | "firstEditionHolofoil" | "reverseHolofoil") => {
    const card = { finish, rarity: "Rare Holo", name: "Clefable", marketPriceUsd: 0 };
    const market = marketFromCatalogPrice({ productId: 1, prices, asOf: today }, card, NOW);
    return market && [market.finish, market.priceUsd];
  };
  assert.deepEqual(priced("holofoil"), ["holofoil", 40]);
  assert.deepEqual(priced("firstEditionHolofoil"), ["firstEditionHolofoil", 150]);
  assert.equal(priced("reverseHolofoil"), null);
});

test("a Japanese card only sold as 1st Edition shows that price, and an English one never does", () => {
  const prices = { firstEditionHolofoil: { usd: 80 } };
  assert.equal(isOnlyFirstEdition(prices), true);
  assert.equal(isOnlyFirstEdition({ ...prices, normal: { usd: 2 } }), false);
  const priced = (rarity: string, japanese: boolean) => {
    const card = { finish: "holofoil" as const, rarity, name: "Dialga", marketPriceUsd: 0 };
    const market = marketFromCatalogPrice(
      { productId: 1, prices, asOf: today, isOnlyFirstEdition: japanese }, card, NOW);
    return market && [market.finish, market.priceUsd];
  };
  assert.deepEqual(priced("Holo Rare", true), ["firstEditionHolofoil", 80]);
  assert.deepEqual(priced("Common", true), ["firstEditionNormal", 80]);
  assert.deepEqual(priced("", true), ["firstEditionHolofoil", 80]);
  assert.equal(priced("Holo Rare", false), null);
});

const product = (productId: number, name: string, number: string): TcgplayerProduct =>
  ({ productId, name, extendedData: [{ name: "Number", value: number }] }) as TcgplayerProduct;
const print = (setId: string, collectorNumber: string, name: string) => ({
  slug: `${setId}-${collectorNumber}`,
  language: "en" as const,
  setId,
  collectorNumber,
  name,
  species: null,
});

test("a TCGplayer product becomes a card's price only when number and name both agree", () => {
  const prints = indexPrints([
    print("sv8", "1", "Exeggcute"),
    print("sv8", "2", "Exeggutor"),
    print("sv8", "3", "Durant ex"),
    print("sv8", "4", "Scatterbug"),
    print("sv7", "1", "Venusaur"),
  ]);
  const match = matchTcgplayerGroup(
    { name: "SV08: Surging Sparks" },
    [
      product(11, "Exeggcute", "001/191"),
      product(12, "Exeggutor", "002/191"),
      product(13, "Durant ex", "003/191"),
      // The only listing of a card is that card, but a staff stamp never is.
      product(14, "Exeggcute (Cosmos Holo)", "001/191"),
      product(15, "Scatterbug (Prerelease) [Staff]", "004/191"),
      product(16, "Pikachu", "004/191"),
    ],
    prints,
    () => null,
  );
  assert.deepEqual(match, { setId: "sv8", products: { 11: "sv8-1", 12: "sv8-2", 13: "sv8-3" } });
});

test("lettered Mews, shortened Energy names and LEGEND halves find their card", () => {
  const print = (collectorNumber: string, name: string) => ({
    slug: `new-${collectorNumber}`, language: "en" as const, setId: "new", collectorNumber, name,
  });
  const product = (productId: number, name: string, number: string): TcgplayerProduct => ({
    productId, name, extendedData: [{ name: "Number", value: number }, { name: "Rarity", value: "Rare" }],
  });
  const match = matchTcgplayerGroup(
    { name: "New Set" },
    [
      product(1, "Mew - R/RGB", "R/RGB"),
      product(2, "Bubbly W Energy", "132/103"),
      product(3, "Darkrai & Cresselia Legend (Top)", "99/102"),
      product(4, "Darkrai & Cresselia Legend (Bottom)", "100/102"),
      product(5, "Pikachu", "58/102"),
      product(6, "Pikachu (Top 8)", "58/102"),
    ],
    indexPrints([
      print("R", "Mew"),
      print("132", "Bubbly Water Energy"),
      print("99", "Darkrai & Cresselia LEGEND"),
      print("100", "Darkrai & Cresselia LEGEND"),
      print("58", "Pikachu"),
    ]),
    () => null,
  );
  assert.deepEqual(match?.products, { 1: "new-R", 2: "new-132", 3: "new-99", 4: "new-100", 5: "new-58" });
});

test("a set no catalog lists is read from its own TCGplayer group", () => {
  const listed = (productId: number, name: string, number: string | null, facts: Record<string, string> = {}) => ({
    productId,
    name,
    imageUrl: `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_200w.jpg`,
    extendedData: Object.entries({ ...(number ? { Number: number, Rarity: "Rare" } : {}), ...facts }).map(
      ([key, value]) => ({ name: key, value }),
    ),
  });
  const cards = cardsOfTcgplayerGroup([
    listed(1, "Eevee Heroes Booster Box", null),
    listed(2, "Umbreon VMAX - 095/069", "095/069", { HP: "310" }),
    listed(3, "Eevee", "058/069", { HP: "50" }),
    listed(4, "Eevee (Mirror Holo)", "058/069", { HP: "50" }),
    listed(5, "Moon & Sun Badge", "064/069", { CardType: "Item" }),
    listed(6, "Aroma Lady", "087/069"),
    listed(7, "Aroma Lady (Full Art)", "087/069"),
  ]);
  assert.deepEqual(
    cards.map((card) => [card.number, card.name, card.supertype]),
    [["095", "Umbreon VMAX", "Pokemon"], ["058", "Eevee", "Pokemon"], ["064", "Moon & Sun Badge", "Trainer"]],
    "boxes, other foils and numbers sold as two cards are left out",
  );
  assert.equal(cards[0].picture, "https://tcgplayer-cdn.tcgplayer.com/product/2_in_1000x1000.jpg");
  assert.equal(groupSetCode("s6a: Eevee Heroes"), "S6a");
  assert.equal(groupSetCode("BW-P Promotional cards"), "BW-P");
  assert.equal(groupSetCode("World Champions Pack"), null);
});

test("only market prices of known finishes are read", () => {
  const rows = [
    { productId: 11, subTypeName: "Holofoil", marketPrice: 12.5 },
    { productId: 11, subTypeName: "Reverse Holofoil", marketPrice: null },
  ] as Parameters<typeof readTcgplayerPrices>[0];
  assert.deepEqual(readTcgplayerPrices(rows).get(11), { holofoil: 12.5 });
});

test("a card nobody bought lately shows what its cheapest seller asks, and says so", () => {
  const row = (productId: number, marketPrice: number | null, lowPrice: number, midPrice: number) => ({
    productId, subTypeName: "Holofoil", marketPrice, lowPrice, midPrice });
  const asks = readTcgplayerAsks([
    row(1, null, 2, 3.5),
    // One seller hoping for a fortune is no price. Two different ones are.
    row(2, null, 9999, 9999),
    row(3, null, 300, 450),
    // It has sold as something else, so its asking price adds nothing.
    row(4, null, 5, 6),
    { ...row(4, 4.5, 4, 5), subTypeName: "Normal" },
  ]);
  assert.deepEqual([...asks], [[1, { holofoil: 2 }], [3, { holofoil: 300 }]]);

  const prices = catalogAsks({ holofoil: 2 });
  const card = { rarity: "Ultra Rare", name: "Mew ex", marketPriceUsd: 0 };
  const market = marketFromCatalogPrice({ productId: 1, prices, asOf: today }, card, NOW);
  assert.deepEqual([market?.priceUsd, market?.isAsking, market?.weekMove, market?.quotes?.[0].basis], [2, true, null, "asking"]);
  // The first real sale starts a history of its own.
  const sold = withCatalogHistory({ holofoil: 5 }, today, { asOf: new Date(NOW - 86_400_000).toISOString(), prices });
  assert.deepEqual(sold, { holofoil: { usd: 5 } });
});

test("no grade is estimated from what a seller asks", () => {
  const raw = (warning?: string) => ({
    marketPriceUsd: 5100,
    gradedPrices: [{ grade: "Ungraded", value: 5100, source: "TCGplayer", evidenceType: "catalog", warning }],
  });
  assert.deepEqual(extractTrustedCatalogRawPrices(raw(ASKING_PRICE_NOTE)), []);
  assert.deepEqual(extractTrustedCatalogRawPrices(raw()), [5100]);
});
