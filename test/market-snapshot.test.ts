import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";

import Database from "better-sqlite3";

import {
  applySnapshotMarket,
  isSamePrint,
  quoteFromTcgdexCard,
  resolveWeekMove,
  type CrawlTarget,
  type SnapshotMarket,
} from "../src/lib/market/market-snapshot";
import { marketFromCatalogPrice } from "../src/lib/market/catalog-market";
import { catalogSetIdCandidates, catalogSlugCandidates, isFormerSetId, resolveTcgdexSetId } from "../src/lib/market/tcgdex-set-ids";
import { withSetName } from "../src/lib/pokemon-cards-index.server";
import { displayableListPriceUsd } from "../src/lib/price/list-price-trust";
import {
  crawlCard,
  runMarketCrawl,
  runSlabDetailCrawl,
  selectCrawlTargets,
  selectSlabTargets,
  type CrawlSources,
} from "../src/lib/market/market-crawler.server";
import {
  applyMarketSnapshotToCard,
  applySnapshotPsaToGradingMarket,
  getSnapshotTrendingResponse,
  overlaySnapshotPrices,
} from "../src/lib/market/market-snapshot-overlay.server";
import {
  openMarketSnapshotDb,
  readSnapshots,
  readStoredPsa,
  recordObservation,
  type SnapshotDb,
} from "../src/lib/market/market-snapshot-store.server";
import type { PokeInvestLookup } from "../src/lib/market/pokeinvest-provider";
import { withStoredMarket } from "../src/lib/market/stored-card-market.server";
import { bestTcgdexUsd } from "../src/lib/price/providers/tcgdex";
import { fetchPublicPageDirect, PublicPageBlockedError } from "../src/lib/public-page-fetch";
import type { TcgdexCardResponse } from "../src/lib/pokemon-tcg/api-types";
import { cardWeekChange } from "../src/lib/trending";
import type { GradedPrice, PsaPopulationSnapshot, SaleRecord, TcgCard } from "../src/types/pokemon";

const DAY_MS = 86_400_000;
const NOW = Date.now();
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY_MS).toISOString();

// Stored rows only: live lookups have their own tests.
process.env.LIVE_MARKET_LOOKUPS = "false";
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "market-snapshot-"));
const openDbs: SnapshotDb[] = [];
let run = 0;
let db: SnapshotDb;

beforeEach(() => {
  run += 1;
  process.env.MARKET_SNAPSHOT_DB_PATH = path.join(tempDir, `snapshots-${run}.sqlite`);
  db = openMarketSnapshotDb();
  openDbs.push(db);
});

after(() => {
  for (const open of openDbs) open.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function target(partial: Partial<CrawlTarget> = {}): CrawlTarget {
  return {
    slug: "sv8-238",
    cardId: "sv8-238",
    language: "en",
    setId: "sv8",
    collectorNumber: "238",
    printedTotal: 191,
    name: "Pikachu ex",
    rarity: "Special Illustration Rare",
    supertype: "Pokémon",
    imageUrl: "https://images.pokemontcg.io/sv8/238_hires.png",
    releaseYear: 2024,
    ...partial,
  };
}

function catalog(
  options: {
    name?: string;
    localId?: string;
    usd?: number;
    trend?: number;
    avg1?: number;
    avg7?: number;
    avg30?: number;
    updated?: string;
  } = {},
): TcgdexCardResponse {
  const updated = options.updated ?? iso(1);
  return {
    id: "sv08-238",
    localId: options.localId ?? "238",
    name: options.name ?? "Pikachu ex",
    rarity: "Special illustration rare",
    variants: { holo: true },
    set: { id: "sv08", name: "Surging Sparks", cardCount: { official: 191, total: 252 } },
    pricing: {
      tcgplayer: { unit: "USD", updated, holofoil: { marketPrice: options.usd ?? 120 } },
      cardmarket: {
        updated,
        trend: options.trend ?? 110,
        avg1: options.avg1 ?? options.trend ?? 110,
        avg7: options.avg7 ?? 100,
        avg30: options.avg30 ?? 100,
      },
    },
  } as unknown as TcgdexCardResponse;
}

function sources(
  record: TcgdexCardResponse | null,
  psa: Awaited<ReturnType<CrawlSources["fetchPsa"]>> = { status: "no_match" },
): CrawlSources {
  return { fetchCatalogCard: async () => record, fetchPsa: async () => psa };
}

const psaHit = {
  status: "ok" as const,
  gradedPrices: [
    {
      grade: "PSA 10",
      value: 480,
      populationCount: 0,
      source: "PriceCharting public page",
      service: "PSA" as const,
      evidenceType: "guide_snapshot" as const,
    },
  ],
  population: {
    status: "verified" as const,
    totalCertified: 900,
    grades: [{ grade: "PSA 10", count: 700 }, { grade: "PSA 9", count: 200 }],
    source: "PriceCharting public population report",
    fetchedAt: iso(0),
    note: "",
  },
};

test("a print matches only when both its number and its name agree", () => {
  const print = { name: "Farfetch’d ex", collectorNumber: "7" };
  assert.ok(isSamePrint(print, { name: "Farfetch'd ex", localId: "007" }));
  assert.ok(!isSamePrint(print, { name: "Farfetch'd ex", localId: "17" }));
  assert.ok(!isSamePrint(print, { name: "Farfetch'd", localId: "007" }));
  assert.ok(
    isSamePrint({ name: "Pikachu", collectorNumber: "TG05" }, { name: "Pikachu", localId: "TG5" }),
  );
});

test("the week move never compares TCGPlayer with Cardmarket", () => {
  // The two markets are 50% apart, but Cardmarket itself only moved 10%.
  const quote = quoteFromTcgdexCard(catalog({ usd: 160, trend: 110, avg7: 100 }), "holofoil", NOW);
  assert.equal(quote?.source, "tcgplayer");
  assert.equal(quote?.priceUsd, 160);
  assert.ok(Math.abs((quote?.averageMove?.percent ?? 0) - 0.1) < 1e-9);
});

test("implausible swings and disagreeing markets get no week move", () => {
  const move = (options: Parameters<typeof catalog>[0]) =>
    quoteFromTcgdexCard(catalog(options), "holofoil", NOW)?.averageMove;
  assert.equal(move({ trend: 400, avg7: 100 }), null);
  assert.equal(move({ trend: 100, avg7: 100, avg30: 10 }), null);
  assert.equal(move({ usd: 900, trend: 110, avg7: 100 }), null);
});

test("a falling card is not reported as a gainer because Cardmarket's trend lags", () => {
  // Real figures for Mega Charizard Y ex #294: 30d 374.72 > 7d 245.79 > 1d 224.98.
  const quote = quoteFromTcgdexCard(
    catalog({ usd: 195.32, trend: 321.44, avg1: 224.98, avg7: 245.79, avg30: 374.72 }),
    "holofoil",
    NOW,
  );
  assert.equal(quote?.priceUsd, 195.32);
  assert.equal(quote?.averageMove, null);
});

test("set ids resolve against TCGdex's real list instead of being padded blindly", () => {
  const known = new Set(["base1", "lc", "sv08", "sv10.5w", "sm7.5", "swsh4.5sv", "swsh12.5gg", "me02.5"]);
  const resolve = (id: string) => resolveTcgdexSetId(id, known);
  assert.equal(resolve("base1"), "base1");
  assert.equal(resolve("base6"), "lc");
  assert.equal(resolve("sv8"), "sv08");
  assert.equal(resolve("rsv10pt5"), "sv10.5w");
  assert.equal(resolve("sm75"), "sm7.5");
  assert.equal(resolve("swsh45sv"), "swsh4.5sv");
  assert.equal(resolve("swsh12pt5gg"), "swsh12.5gg");
  assert.equal(resolve("me2pt5"), "me02.5");
  assert.equal(resolve("unknown1"), null);
});

test("a TCGdex link finds the card under the id the catalog stores it by", () => {
  const finds = (slug: string, stored: string) => assert.ok(catalogSlugCandidates(slug).includes(stored), slug);
  finds("sv08.5-001", "sv8pt5-1");
  finds("sv08-238", "sv8-238");
  finds("me01-001", "me1-1");
  finds("sm7.5-1", "sm75-1");
  finds("swsh4.5sv-SV001", "swsh45sv-SV1");
  finds("swsh10.5-001", "pgo-1");
  finds("sv10.5w-001", "rsv10pt5-1");
  assert.equal(catalogSlugCandidates("swsh7-215")[0], "swsh7-215");
  assert.deepEqual(catalogSlugCandidates("ja--SV8a-205"), ["ja--SV8a-205"]);
  finds("ja--SM5p-054", "ja--SM5+-054");
  // TCGdex renamed these, and each card is stored under both names.
  assert.deepEqual(catalogSlugCandidates("ja--sn11-029"), ["ja--sn11-029", "ja--SM11-029"]);
  assert.deepEqual(catalogSlugCandidates("ja--M2a-223"), ["ja--M2a-223", "ja--M2A-223"]);
  assert.deepEqual(catalogSetIdCandidates("sn11"), ["SM11", "sn11"]);
  assert.equal(catalogSetIdCandidates("sm11")[0], "sm11", "the English set is another one");
  assert.deepEqual(["SM11", "sn11", "sm11"].map(isFormerSetId), [false, true, false]);
});

test("a card shows its set's name where the catalog only has the code, and never a printed Japanese one", () => {
  const card = { name: "Gengar V", setCode: "SGG", setName: "SGG", setEnglishName: "SGG" } as TcgCard;
  const deck = { name: "Gengar VMAX High-Class Deck", englishName: "Gengar VMAX High-Class Deck" };
  assert.equal(withSetName(card, "SGG", deck).setEnglishName, deck.englishName);
  assert.equal(withSetName(card, "SGG", null), card);
  assert.equal(withSetName(card, "SGG", { name: "ダークラッシュ", englishName: "ダークラッシュ" }), card);
  const named = { ...card, setEnglishName: "Miracle Twin" };
  assert.equal(withSetName(named, "SM11", { name: "ミラクルツイン", englishName: "Tag Bolt" }), named);
});

test("a real price is shown even where the catalog had only guessed one", () => {
  const guess = { source: "Early market estimate", status: "estimated", fetchedAt: "", confidence: 0.28 };
  const card = {
    slug: "sv08.5-006", name: "Leafeon ex", language: "en", finish: "holofoil", rarity: "Localized release",
    marketPriceUsd: 2, gradedPrices: [], priceHistory: [], sources: [guess],
  } as unknown as TcgCard;
  assert.equal(displayableListPriceUsd(card), 0);
  const market = { priceUsd: 3.14, source: "tcgplayer", finish: "holofoil", asOf: "2026-12-24T09:00:00Z", weekMove: null, priceHistory: [] };
  const priced = (guessed: TcgCard) => applySnapshotMarket(guessed, market as unknown as SnapshotMarket);
  assert.equal(displayableListPriceUsd(priced(card)), 3.14);
  // The finish that came with the guess is a guess too: this card is only sold as a holo.
  const finishMarkets = [{ id: "normal", ungradedUsd: 2 }, { id: "holofoil", ungradedUsd: 0 }];
  const wrongFinish = priced({ ...card, finish: "normal", finishMarkets } as unknown as TcgCard);
  assert.equal(displayableListPriceUsd(wrongFinish), 3.14);
  assert.deepEqual(wrongFinish.finishMarkets?.map((finish) => finish.ungradedUsd), [0, 3.14]);
  assert.equal(marketFromCatalogPrice(
    { productId: 1, prices: { holofoil: { usd: 0.4 } }, asOf: new Date(NOW).toISOString() },
    { ...card, finish: "normal" }, NOW)?.priceUsd, 0.4);
});

test("a tile linked by its TCGdex id still finds the stored row", async () => {
  await crawlCard(db, target(), sources(catalog({ usd: 120 })), NOW);
  assert.equal(readSnapshots(["sv08-238"]).get("sv08-238")?.market?.priceUsd, 120);
  assert.equal(readSnapshots(["sv8-238"]).get("sv8-238")?.market?.priceUsd, 120);
});

test("a tile whose finish was only guessed takes the stored finish and price", async () => {
  await crawlCard(db, target(), sources(catalog({ usd: 120 })), NOW);
  const bare = readSnapshots(["sv8-238"]).get("sv8-238")!.card;
  const tile = async (finish: "normal" | "reverseHolofoil", marketPriceUsd: number) =>
    (await overlaySnapshotPrices([
      { card: { ...bare, slug: "sv08-238", finish, marketPriceUsd }, score: 0, matchReason: "" },
    ]))[0].card;
  assert.equal((await tile("normal", 0)).marketPriceUsd, 120);
  assert.equal((await tile("normal", 0)).finish, "holofoil");
  // Nobody sells this card in either of these, so both were guesses.
  assert.equal((await tile("normal", 4)).marketPriceUsd, 120);
  assert.equal((await tile("reverseHolofoil", 0)).finish, "holofoil");
});

test("one odd sale cannot inflate the week move past the trend", () => {
  const percent = (options: Parameters<typeof catalog>[0]) =>
    quoteFromTcgdexCard(catalog(options), "holofoil", NOW)?.averageMove?.percent ?? 0;
  assert.ok(Math.abs(percent({ trend: 114, avg1: 154 }) - 0.14) < 1e-9);
  assert.ok(Math.abs(percent({ trend: 80, avg1: 95 }) + 0.05) < 1e-9);
});

test("the live TCGdex price reads the TCGPlayer bucket for the print's own finish", () => {
  const pricing = {
    cardmarket: { trend: 321.44 },
    tcgplayer: { holofoil: { marketPrice: 195.32 }, "reverse-holofoil": { marketPrice: 12 } },
  };
  assert.equal(bestTcgdexUsd(pricing, "holofoil"), 195.32);
  assert.equal(bestTcgdexUsd(pricing, "reverseHolofoil"), 12);
  assert.equal(bestTcgdexUsd(pricing), 195.32);
  // No bucket for this finish: fall back to Cardmarket, never to another finish.
  assert.ok(Math.abs(bestTcgdexUsd(pricing, "normal") - 321.44 * 1.08) < 1e-9);
});

test("a price the marketplace stopped updating is not treated as current", () => {
  assert.equal(quoteFromTcgdexCard(catalog({ updated: iso(60) }), "holofoil", NOW), null);
});

test("a recorded week-old price replaces the average, from the same market only", () => {
  const quote = quoteFromTcgdexCard(catalog({ usd: 120 }), "holofoil", NOW)!;
  const observation = (daysAgo: number, priceUsd: number, source: "tcgplayer" | "cardmarket") => ({
    observedOn: iso(daysAgo).slice(0, 10),
    priceUsd,
    source,
  });

  assert.equal(
    resolveWeekMove(quote, [observation(8, 60, "cardmarket"), observation(2, 90, "tcgplayer")])
      ?.basis,
    "cardmarket-7d-average",
  );
  const observed = resolveWeekMove(quote, [observation(8, 100, "tcgplayer")]);
  assert.equal(observed?.basis, "observed");
  assert.ok(Math.abs(observed!.percent - 0.2) < 1e-9);
});

test("an unmatched print stays pending and stores no price", async () => {
  const outcome = await crawlCard(db, target(), sources(null), NOW);
  assert.equal(outcome.status, "pending");
  assert.equal(readSnapshots(["sv8-238"]).size, 0);
  assert.equal(await getSnapshotTrendingResponse("all"), null);
});

test("a blocked PSA source is recorded and does not cost the raw price", async () => {
  const outcome = await crawlCard(
    db,
    target(),
    sources(catalog(), { status: "blocked", error: "HTTP 403" }),
    NOW,
  );
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.psaStatus, "blocked");
  const row = db.prepare("SELECT psa_status, psa_error FROM market_snapshots").get();
  assert.deepEqual({ ...(row as object) }, { psa_status: "blocked", psa_error: "HTTP 403" });
  assert.equal(readSnapshots(["sv8-238"]).get("sv8-238")?.market?.priceUsd, 120);
});

test("a failed recrawl keeps the last good price and PSA data", async () => {
  await crawlCard(db, target(), sources(catalog(), psaHit), NOW - DAY_MS);
  const failing: CrawlSources = {
    fetchCatalogCard: async () => {
      throw new Error("HTTP 502");
    },
    fetchPsa: async () => ({ status: "no_match" }),
  };
  assert.equal((await crawlCard(db, target(), failing, NOW)).status, "error");

  const stored = readSnapshots(["sv8-238"]).get("sv8-238");
  assert.equal(stored?.market?.priceUsd, 120);
  assert.equal(stored?.psa?.population?.totalCertified, 900);
});

test("PSA counts at every grade are kept for a week and outlast a bare total", async () => {
  let asked = 0;
  const totalOnly: CrawlSources = {
    ...sources(catalog(), psaHit),
    fetchPsa: async () => {
      asked += 1;
      return {
        ...psaHit,
        population: { ...psaHit.population!, grades: [], totalCertified: 950 },
      };
    },
  };
  const total = () => readSnapshots(["sv8-238"]).get("sv8-238")?.psa?.population?.totalCertified;

  await crawlCard(db, target(), sources(catalog(), psaHit), NOW - 8 * DAY_MS);
  await crawlCard(db, target(), totalOnly, NOW - 2 * DAY_MS);
  assert.equal(asked, 0);
  await crawlCard(db, target(), totalOnly, NOW);
  assert.equal(asked, 1);
  assert.equal(total(), 900);
});

/** A lookup that answers from memory and stops when its call allowance runs out. */
function fakePokeInvest(calls: number): PokeInvestLookup & { found: string[] } {
  const found: string[] = [];
  const take = <T>(answer: T) => (calls > 0 ? ((calls -= 1), answer) : null);
  return {
    found,
    searchCards: async () => [],
    open: async () => null,
    openProduct: async () => null,
    openCounts: async () => null,
    listSets: async () => ({}),
    openSet: async () => [],
    pickOpened: async () => null,
    find: async (card) => {
      found.push(card.slug);
      return { id: "pi_1", name: "Pikachu ex #238", number: "238", set: "Surging Sparks", type: "card" };
    },
    collect: async (_match, due) => ({
      census: due.census ? take({ population: { psa_10: 760, psa_9: 240, total: 1000 } }) : null,
      sales: due.sales
        ? take({ sales: [{ date: "2026-12-01", price_usd: 495, platform: "eBay", sale_type: "best_offer", grader: "PSA", grade: "10" }] })
        : null,
      prices: due.prices
        ? take({ graded: [{ grader: "PSA", grade: "10", median_usd: 500 }, { grader: "PSA", grade: "9", median_usd: 150 }] })
        : null,
    }),
    canCollect: () => calls > 0,
  };
}

test("slab detail is collected once a week and shown with recent sales", async () => {
  const summary = { ...psaHit, population: { ...psaHit.population, grades: [], totalCertified: 990 } };
  const now = Date.now();
  await crawlCard(db, target(), sources(catalog({ updated: iso(0) }), summary), now);
  const lookup = fakePokeInvest(3);
  assert.deepEqual(await runSlabDetailCrawl(db, lookup, { max: 0 }), {
    cards: 1,
    prices: 1,
    census: 1,
    sales: 1,
    stoppedBy: null,
  });
  assert.equal(selectSlabTargets(db).length, 0);
  assert.equal(selectSlabTargets(db, now + 8 * DAY_MS).length, 1);

  const market = await applySnapshotPsaToGradingMarket(
    { gradedPrices: [], psaPopulation: null, recentSales: [] },
    { slug: "sv8-238" },
  );
  const prices = market.gradedPrices as unknown as GradedPrice[];
  assert.deepEqual(
    prices.map(({ grade, value, populationCount }) => [grade, value, populationCount]),
    [["PSA 10", 500, 760], ["PSA 9", 150, 240]],
  );
  assert.deepEqual(
    (market.recentSales as unknown as SaleRecord[]).map((sale) => [sale.condition, sale.price, sale.saleType]),
    [["PSA 10", 495, "best_offer"]],
  );

  // A later summary keeps the detail that is still in date.
  await crawlCard(db, target(), sources(catalog({ updated: iso(0) }), summary), now + 8 * DAY_MS);
  const kept = readStoredPsa(db, "sv8-238", now + 8 * DAY_MS);
  assert.equal(kept?.gradedPrices.length, 2);
  assert.equal(kept?.population?.grades.length, 2);
  assert.equal(kept?.recentSales?.length, 1);
});

test("a spent allowance stops the detail pass and leaves the missing parts due", async () => {
  await crawlCard(db, target(), sources(catalog(), psaHit), Date.now());
  await crawlCard(db, target({ cardId: "sv8-239" }), sources(catalog(), psaHit), Date.now());
  const lookup = fakePokeInvest(1);
  const totals = await runSlabDetailCrawl(db, lookup, { max: 0 });
  assert.deepEqual([totals.census, totals.sales, totals.prices], [1, 0, 0]);
  assert.equal(lookup.found.length, 1);
  assert.match(totals.stoppedBy ?? "", /allowance/);
  assert.equal(selectSlabTargets(db).length, 2);
});

test("Dex landing ranks by stored momentum, not price", async () => {
  await crawlCard(
    db,
    target({ slug: "sv8-1", cardId: "sv8-1", name: "Flat Grail" }),
    sources(catalog({ usd: 3000, trend: 2800, avg7: 2800, avg30: 2800 })),
    NOW,
  );
  await crawlCard(
    db,
    target({ slug: "sv8-2", cardId: "sv8-2", collectorNumber: "2", name: "Small Riser" }),
    sources(catalog({ usd: 20, trend: 19, avg7: 17.5, avg30: 17 })),
    NOW,
  );
  await crawlCard(
    db,
    target({ slug: "sv8-3", cardId: "sv8-3", collectorNumber: "3", name: "Big Riser" }),
    sources(catalog({ usd: 40, trend: 40, avg7: 30, avg30: 28 })),
    NOW,
  );

  const landing = await getSnapshotTrendingResponse("all");
  assert.deepEqual(
    landing?.results.map((result) => result.card.name),
    ["Big Riser", "Small Riser"],
  );
  const change = cardWeekChange(landing!.results[0]!.card);
  assert.equal(change?.current, 40);
  assert.ok(Math.abs(change!.percent - 1 / 3) < 1e-9);
  assert.equal(change?.versusAverage, true);
  assert.equal(await getSnapshotTrendingResponse("ja"), null);
});

test("snapshots age out of the landing instead of showing an old week", async () => {
  await crawlCard(db, target(), sources(catalog({ updated: iso(20) })), NOW - 19 * DAY_MS);
  assert.equal(await getSnapshotTrendingResponse("all"), null);
});

test("card detail reads stored PSA prices and population", async () => {
  await crawlCard(db, target(), sources(catalog(), psaHit), NOW);
  const bare = readSnapshots(["sv8-238"]).get("sv8-238")!.card;

  const card = await applyMarketSnapshotToCard(bare);
  const psa10 = card.gradedPrices.find((price) => price.grade === "PSA 10");
  assert.equal(psa10?.value, 480);
  assert.equal(psa10?.populationCount, 700);
  assert.equal(psa10?.source, "PriceCharting public page");
  assert.equal(card.psaPopulation.totalCertified, 900);
  assert.equal(card.marketPriceUsd, 120);

  // The finish on a catalog card can be a guess, and it still gets both.
  for (const finish of ["normal", "reverseHolofoil"] as const) {
    const guessed = await applyMarketSnapshotToCard({ ...bare, finish, marketPriceUsd: 0 });
    assert.equal(guessed.finish, "holofoil");
    assert.equal(guessed.marketPriceUsd, 120);
    assert.equal(guessed.psaPopulation.totalCertified, 900);
  }
});

test("a card page shows stored prices, never ones saved by an earlier view", async () => {
  await crawlCard(db, target(), sources(catalog(), psaHit), NOW);
  const bare = readSnapshots(["sv8-238"]).get("sv8-238")!.card;
  const saved: TcgCard = {
    ...bare,
    gradedPrices: [
      ...bare.gradedPrices,
      { grade: "PSA 9", value: 1851, source: "TCGFish market snapshot", evidenceType: "guide_snapshot" },
    ] as TcgCard["gradedPrices"],
    psaPopulation: {
      ...bare.psaPopulation,
      status: "verified",
      totalCertified: 29401,
      grades: [{ grade: "PSA 1", count: 20587 }] as TcgCard["psaPopulation"]["grades"],
    },
  };
  const sourcesOf = (card: TcgCard) => card.gradedPrices.map((price) => price.source ?? "").join("|");

  const shown = await withStoredMarket(saved);
  assert.equal(shown.complete, true);
  assert.equal(shown.card.gradedPrices.find((price) => price.grade === "PSA 10")?.value, 480);
  assert.equal(shown.card.psaPopulation.totalCertified, 900);
  assert.doesNotMatch(sourcesOf(shown.card), /TCGFish/);

  // Nothing is stored for this print, so nothing but labelled estimates may appear.
  const unknown = await withStoredMarket({ ...saved, slug: "sv8-999" });
  assert.equal(unknown.complete, true);
  assert.equal(unknown.card.psaPopulation.totalCertified, null);
  for (const price of unknown.card.gradedPrices.filter((row) => row.grade !== "Ungraded")) {
    assert.equal(price.evidenceType, "estimate");
  }

  // The database did not answer: no estimates, because real prices may be stored.
  const slow = await withStoredMarket(saved, { slug: saved.slug, snapshots: Promise.resolve(null) });
  assert.equal(slow.complete, false);
  assert.deepEqual(
    slow.card.gradedPrices.filter((price) => price.grade !== "Ungraded"),
    [],
  );
  assert.equal(slow.card.psaPopulation.totalCertified, null);
});

test("a live grading answer cannot replace stored PSA data with estimates", async () => {
  await crawlCard(db, target(), sources(catalog(), psaHit), NOW);
  const estimate = {
    grade: "PSA 10",
    value: 90,
    populationCount: 0,
    source: "PSA grade estimate",
    evidenceType: "estimate" as const,
    warning: "Display-only estimate.",
    estimate: { lowUsd: 60, midpointUsd: 90, highUsd: 120 } as never,
  };
  const live = { gradedPrices: [estimate], psaPopulation: null };

  const kept = await applySnapshotPsaToGradingMarket(live, { slug: "sv8-238", finish: null });
  assert.equal(kept.gradedPrices[0].value, 480);
  assert.equal(kept.gradedPrices[0].estimate, undefined);
  assert.equal(kept.gradedPrices[0].warning, undefined);
  assert.equal((kept.psaPopulation as unknown as PsaPopulationSnapshot).totalCertified, 900);

  // PSA counts only grow: 342 + 72 is an older reading of this print than 900,
  // even though the page was fetched later and its total includes CGC.
  const census = (psa10: number, psa9: number) =>
    ({
      ...psaHit.population,
      grades: [
        { grade: "PSA 10", count: psa10, service: "PSA" },
        { grade: "PSA 9", count: psa9, service: "PSA" },
        { grade: "CGC 10", count: 5000, service: "CGC" },
      ],
      totalCertified: psa10 + psa9 + 5000,
      source: "other",
      fetchedAt: iso(-1),
    }) as PsaPopulationSnapshot;
  const chosen = async (psaPopulation: PsaPopulationSnapshot) =>
    (await applySnapshotPsaToGradingMarket({ psaPopulation }, { slug: "sv8-238" })).psaPopulation.source;
  assert.equal(await chosen(census(342, 72)), psaHit.population.source);
  assert.equal(await chosen(census(800, 150)), "other");

  // A later bare total joins older counts at each grade instead of replacing them.
  const bareTotal = { ...psaHit, population: { ...psaHit.population, grades: [] } };
  await crawlCard(db, target({ cardId: "sv8-239" }), sources(catalog(), bareTotal), NOW);
  const againstTotal = async (psaPopulation: PsaPopulationSnapshot) =>
    (await applySnapshotPsaToGradingMarket({ psaPopulation }, { slug: "sv8-239" })).psaPopulation;
  const joined = await againstTotal(census(342, 72));
  assert.deepEqual([joined.source, joined.grades.length, joined.latestPsaTotal], ["other", 3, 900]);
  assert.equal((await againstTotal(census(800, 150))).latestPsaTotal, undefined);
  // The English release's counts are not this print's, however large they are.
  const standIn = { ...census(9000, 9000), attribution: "english_parallel_psa" } as PsaPopulationSnapshot;
  assert.equal((await againstTotal(standIn)).source, psaHit.population.source);

  assert.equal(
    await applySnapshotPsaToGradingMarket(live, { slug: "sv8-238", finish: "reverseHolofoil" }),
    live,
  );
});

test("search overlay keeps a price backed by sold comps", async () => {
  await crawlCard(db, target(), sources(catalog()), NOW);
  const bare = readSnapshots(["sv8-238"]).get("sv8-238")!.card;
  const comps = {
    ...bare,
    marketPriceUsd: 135,
    priceConsensus: {
      finalEstimateUsd: 135,
      confidence: "high" as const,
      confidenceScore: 0.8,
      sourceCount: 1,
      sampleCount: 5,
      methodology: "",
      sources: [
        {
          source: "eBay",
          value: 135,
          confidence: "high" as const,
          confidenceScore: 0.8,
          evidenceType: "sold_comp" as const,
          note: "",
        },
      ],
    },
  };
  const [plain, sold] = await overlaySnapshotPrices(
    [bare, comps].map((card) => ({ card, score: 0, matchReason: "" })),
  );
  assert.equal(plain?.card.marketPriceUsd, 120);
  assert.equal(sold?.card.marketPriceUsd, 135);
  assert.ok(sold?.card.weekMove);
});

function cardsIndex() {
  const index = new Database(":memory:");
  openDbs.push(index);
  index.exec(`CREATE TABLE cards_index (
    slug TEXT, card_id TEXT, language_code TEXT, set_id TEXT, collector_number TEXT,
    printed_total INTEGER, name TEXT, rarity TEXT, supertype TEXT, image_url TEXT, release_year INTEGER
  )`);
  const add = (id: string, language: string, number: string, rarity: string, year: number) =>
    index
      .prepare("INSERT INTO cards_index VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(`${language}--${id}`, id, language, "set", number, 100, id, rarity, "Pokemon", "", year);
  add("old-common", "en", "5", "Common", 1999);
  add("new-common", "en", "6", "Common", 2026);
  add("old-chase", "en", "7", "Rare Secret", 2010);
  add("new-chase", "en", "8", "Illustration Rare", 2026);
  add("ja-secret", "ja", "120", "", 2026);
  add("official-37382", "ja", "101", "Super Rare", 2026);
  return index;
}

test("crawl order puts cards owed a PSA lookup first, then recent chase cards, and skips cards tried within the TTL", async () => {
  const index = cardsIndex();
  const options = { language: "all" as const, ttlMs: DAY_MS, max: 0, nowMs: NOW };
  assert.deepEqual(
    selectCrawlTargets(index, db, options).map((item) => item.slug),
    ["new-chase", "ja--ja-secret", "old-chase", "new-common", "old-common"],
  );

  const at = (id: string) => target({ slug: id, cardId: id });
  await crawlCard(db, at("new-chase"), sources(catalog()), NOW - 2 * 3_600_000);
  await crawlCard(db, at("old-chase"), sources(catalog()), NOW - 2 * DAY_MS);
  const failing: CrawlSources = {
    fetchCatalogCard: async () => {
      throw new Error("timeout");
    },
    fetchPsa: async () => ({ status: "no_match" }),
  };
  await crawlCard(db, at("new-common"), failing, NOW);
  const refused = sources(catalog(), { status: "blocked", error: "HTTP 403" });
  await crawlCard(db, at("old-common"), refused, NOW);

  assert.deepEqual(
    selectCrawlTargets(index, db, { ...options, language: "en" }).map((item) => item.slug),
    ["old-common", "old-chase", "new-common"],
  );
  assert.equal(selectCrawlTargets(index, db, { ...options, max: 2 }).length, 2);
});

test("a capped daily crawl reaches new cards instead of refreshing the same ones", async () => {
  const index = cardsIndex();
  const tried = (id: string, daysAgo: number) =>
    crawlCard(db, target({ slug: id, cardId: id }), sources(catalog()), NOW - daysAgo * DAY_MS);
  await tried("new-chase", 2);
  await tried("old-chase", 3);

  const options = { language: "en" as const, ttlMs: DAY_MS, nowMs: NOW };
  assert.deepEqual(
    selectCrawlTargets(index, db, { ...options, max: 2 }).map((item) => item.slug),
    ["new-common", "old-chase"],
  );
  assert.deepEqual(
    selectCrawlTargets(index, db, { ...options, max: 0 }).map((item) => item.slug),
    ["new-common", "old-chase", "old-common", "new-chase"],
  );
});

test("an interrupted crawl keeps finished cards and stops taking new ones", async () => {
  const stop = new AbortController();
  const targets = ["a", "b", "c"].map((id) => target({ slug: id, cardId: id }));
  const result = await runMarketCrawl(db, targets, {
    concurrency: 1,
    sources: sources(catalog()),
    signal: stop.signal,
    onOutcome: (_outcome, done) => {
      if (done === 2) stop.abort();
    },
  });
  assert.deepEqual(result, { done: 2, stoppedBy: "interrupted" });
  assert.equal(readSnapshots(["a", "b", "c"]).size, 2);
});

test("a refused page is final: one request, no reader proxy, then the host is skipped", async (t) => {
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requested.push(url);
    assert.match(new Headers(init.headers).get("user-agent") ?? "", /PokePokedexCrawler/);
    return new Response("<title>Just a moment...</title>", { status: 403 });
  });

  const url = "https://refuses.example/game/card";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(fetchPublicPageDirect(url, { minIntervalMs: 0 }), PublicPageBlockedError);
  }
  assert.deepEqual(requested, [url]);
});

test("an own observation is stored under the marketplace's date", async () => {
  await crawlCard(db, target(), sources(catalog({ updated: iso(2) })), NOW);
  recordObservation(db, "sv8-238", {
    observedOn: iso(9).slice(0, 10),
    source: "tcgplayer",
    priceUsd: 100,
  });
  await crawlCard(db, target(), sources(catalog({ updated: iso(2) })), NOW);
  const stored = readSnapshots(["sv8-238"]).get("sv8-238");
  assert.deepEqual(
    stored?.market?.priceHistory.map((point) => point.date),
    [iso(9).slice(0, 10), iso(2).slice(0, 10)],
  );
  assert.equal(stored?.market?.weekMove?.basis, "observed");
});
