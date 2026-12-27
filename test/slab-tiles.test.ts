import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSlabTileGroups,
  countGrades,
  findLowestListing,
  isSlabGrade,
  openingGrade,
  otherPriceSites,
  tilesShowCensus,
  topGrades,
} from "../src/lib/market/slab-tiles";
import type { ActiveListing, GradedPrice, MarketQuote, PsaPopulationSnapshot, SaleRecord } from "../src/types/pokemon";

const price = (grade: string, value: number, extra: Partial<GradedPrice> = {}) =>
  ({ grade, value, populationCount: 0, evidenceType: "guide_snapshot", ...extra }) as GradedPrice;
const census = (extra: Partial<PsaPopulationSnapshot> = {}) =>
  ({ status: "verified", totalCertified: null, grades: [], source: "", fetchedAt: null, note: "", ...extra }) as PsaPopulationSnapshot;

test("tiles group counts, real prices and sales by grader, best grade first", () => {
  const groups = buildSlabTileGroups({
    gradedPrices: [
      price("Ungraded", 20),
      price("PSA 9", 60, { evidenceType: "estimate" }),
      price("CGC 10", 90),
      price("CGC 10 Pristine", 130),
    ],
    psaPopulation: census({
      totalCertified: 1000,
      cgcTotal: 254,
      grades: [{ grade: "PSA 9", count: 240 }, { grade: "PSA 10", count: 760 }],
    }),
    recentSales: [{ condition: "BGS 9.5" } as SaleRecord, { condition: "Ungraded" } as SaleRecord],
  });
  assert.deepEqual(
    groups.map(({ service, total, tiles }) => [
      service,
      total,
      tiles.map(({ label, count, priceUsd }) => [label, count, priceUsd]),
    ]),
    [
      ["PSA", 1000, [["10", 760, null], ["9", 240, null]]],
      ["CGC", 254, [["10 Pristine", null, 130], ["10", null, 90]]],
      ["BGS", null, [["9.5", null, null]]],
    ],
  );
});

test("an estimate is kept apart from real prices, and gives way to one", () => {
  const estimate = price("PSA 10", 480, { evidenceType: "estimate" });
  const tileFor = (gradedPrices: GradedPrice[]) =>
    buildSlabTileGroups({ gradedPrices, psaPopulation: census() })[0].tiles[0];
  const alone = tileFor([estimate]);
  assert.deepEqual([alone.priceUsd, alone.estimateUsd], [null, 480]);
  const real = tileFor([estimate, price("PSA 10", 500)]);
  assert.deepEqual([real.priceUsd, real.estimateUsd], [500, null]);
});

test("combined and collection counts are never shown as one grader's population", () => {
  const combined = census({ totalCertified: 50, grades: [{ grade: "PSA+CGC 10", count: 50 }] });
  assert.deepEqual(buildSlabTileGroups({ gradedPrices: [], psaPopulation: combined }), []);
  const held = census({ populationKind: "collection", totalCertified: 3, grades: [{ grade: "PSA 10", count: 3 }] });
  assert.deepEqual(buildSlabTileGroups({ gradedPrices: [], psaPopulation: held }), []);
  assert.ok(isSlabGrade("BGS 10 Black") && !isSlabGrade("PSA+CGC 10") && !isSlabGrade("Ungraded"));
});

test("a newer PSA total sits beside older counts and says so", () => {
  const grades = [{ grade: "PSA 10", count: 5487 }, { grade: "CGC 10", count: 1055 }];
  const [psa, cgc] = buildSlabTileGroups({
    gradedPrices: [],
    psaPopulation: census({ totalCertified: 6542, latestPsaTotal: 24563, grades }),
  });
  assert.deepEqual([psa.total, psa.countsAreOlder, psa.tiles[0].count], [24563, true, 5487]);
  assert.deepEqual([cgc.total, cgc.countsAreOlder], [1055, false]);
  const standIn = census({ attribution: "english_parallel_psa", totalCertified: 6542, grades });
  assert.deepEqual(buildSlabTileGroups({ gradedPrices: [], psaPopulation: standIn }), []);
});

test("a bare PSA total is shown even before any grade is known", () => {
  const [psa] = buildSlabTileGroups({ gradedPrices: [], psaPopulation: census({ totalCertified: 2567 }) });
  assert.deepEqual([psa.service, psa.total, psa.tiles], ["PSA", 2567, []]);
});

test("the lowest listing follows the chosen grade and needs a link", () => {
  const listing = (grade: string, priceUsd: number, listingUrl?: string) =>
    ({ title: "", grade, priceUsd, listingUrl, source: "eBay", fetchedAt: "" }) as ActiveListing;
  const listings = [listing("PSA 9", 60, "https://a"), listing("PSA 10", 150, "https://b"), listing("PSA 10", 5)];
  assert.equal(findLowestListing(listings, null)?.priceUsd, 60);
  assert.equal(findLowestListing(listings, "PSA 10")?.priceUsd, 150);
  assert.equal(findLowestListing(listings, "CGC 10"), null);
});

test("a grade only a marketplace has a price for still gets one on its tile", () => {
  const quote = (grade: string, source: string, priceUsd: number) =>
    ({ grade, source, priceUsd, basis: "sales", asOf: "" }) as MarketQuote;
  const [psa] = buildSlabTileGroups({
    gradedPrices: [price("PSA 10", 500), price("PSA 9", 60, { evidenceType: "estimate" })],
    marketQuotes: [quote("PSA 9", "eBay", 70), quote("PSA 9", "Goldin", 90), quote("PSA 10", "eBay", 480), quote("Ungraded", "eBay", 9)],
    psaPopulation: census({ totalCertified: 5, grades: [{ grade: "PSA 1", count: 5 }] }),
  });
  assert.deepEqual(
    psa.tiles.map((tile) => [tile.label, tile.priceUsd, tile.estimateUsd]),
    [["10", 500, null], ["9", 70, null], ["1", null, null]],
  );
});

test("the page opens on the preferred grader, else the raw card, else any price", () => {
  const groups = buildSlabTileGroups({
    gradedPrices: [price("PSA 9", 60), price("CGC 10", 90)],
    psaPopulation: census({ grades: [{ grade: "PSA 10", count: 1 }] }),
  });
  assert.equal(openingGrade(groups, true, "All"), "Ungraded");
  assert.equal(openingGrade(groups, true, "PSA"), "PSA 9", "a grade with no price is passed over");
  assert.equal(openingGrade(groups, true, "TAG"), "Ungraded");
  assert.equal(openingGrade(groups, false, "All"), "PSA 9");
  assert.equal(openingGrade([], false, "All"), "Ungraded");
});

test("a long list opens on the top grades, and always keeps the chosen one", () => {
  const list = (service: string, grades: string[]) => grades.map((grade) => price(`${service} ${grade}`, 10));
  const halves = ["10", "9.5", "9", "8.5", "8", "7.5", "7", "6.5", "6", "5.5", "5"];
  const groups = buildSlabTileGroups({
    gradedPrices: [
      ...list("PSA", ["10", "9", "8.5", "8", "7.5", "7", "6", "5", "4", "3", "2", "1"]),
      ...list("CGC", halves),
      ...list("BGS", ["9.5", "9", "8.5", "8", "7"]),
      ...list("TAG", ["9", "8"]),
    ],
    psaPopulation: census(),
  });
  const shown = (chosen: string) =>
    Object.fromEntries(topGrades(groups, chosen).map(({ service, tiles }) => [service, tiles.map((tile) => tile.label)]));

  assert.equal(countGrades(groups), 30);
  assert.deepEqual(shown("Ungraded"), {
    PSA: ["10", "9", "8", "7", "6", "5", "4", "3", "2", "1"],
    CGC: ["10", "9.5", "9", "8.5"],
    BGS: ["9.5", "9", "8.5", "8", "7"],
    TAG: ["9", "8"],
  });
  assert.deepEqual(shown("CGC 5.5").CGC, ["10", "9.5", "9", "8.5", "5.5"]);
  const few = groups.filter(({ service }) => service !== "CGC");
  assert.deepEqual(topGrades(few, "Ungraded"), few, "a list that fits is never cut");
});

test("a count is listed again only when the tiles cannot show it", () => {
  assert.ok(tilesShowCensus(census({ grades: [{ grade: "PSA 10", count: 1 }] })));
  assert.ok(tilesShowCensus(census({ totalCertified: 12 })));
  assert.ok(!tilesShowCensus(census()));
  assert.ok(!tilesShowCensus(census({ grades: [{ grade: "PSA+CGC 10", count: 1 }] })));
  assert.ok(!tilesShowCensus(census({ populationKind: "collection", totalCertified: 3 })));
  assert.ok(otherPriceSites("x").some((site) => site.name === "CGC population"));
});
