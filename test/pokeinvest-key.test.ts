import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import {
  keyCallCeiling,
  keyCallsUsed,
  noteKeyCalls,
  pauseLookups,
  remainingLookups,
  searchesKeptFromSweep,
  takeKeyCalls,
  takeLookup,
} from "../src/lib/market/market-lookup-allowance.server";
import {
  createPokeInvestLookup,
  pickSetCard,
  pricesFromSetCard,
  readPokeInvestPsa,
} from "../src/lib/market/pokeinvest-provider";
import { planPurchases, setKey, type SetNeed } from "../src/lib/market/pokeinvest-sets";
import type { TcgCard } from "../src/types/pokemon";

delete process.env.DATABASE_URL;
delete process.env.POKEINVEST_API_KEY;
afterEach(() => {
  delete process.env.POKEINVEST_API_KEY;
});

const card = (finish: string) =>
  ({ slug: "ecard3-84", language: "en", name: "Pikachu", collectorNumber: "84", finish }) as TcgCard;
const row = (name: string, extra = {}) => ({ pokeinvest_id: name, tcgplayer_id: "88074", name, ...extra });

test("a set's row is taken only for the same version of the card", () => {
  const rows = [
    row("Pikachu #84"),
    row("Pikachu [Reverse Holo] #84"),
    row("Pikachu Pack", { sealed: true }),
    row("Raichu #85", { tcgplayer_id: "1" }),
  ];
  assert.equal(pickSetCard(card("normal"), rows, 88074)?.name, "Pikachu #84");
  assert.equal(pickSetCard(card("reverseHolofoil"), rows, 88074)?.name, "Pikachu [Reverse Holo] #84");
  assert.equal(pickSetCard(card("firstEditionNormal"), rows, 88074), null);
  assert.equal(pickSetCard(card("normal"), [...rows, row("Pikachu #84")], 88074), null, "two fit");
});

test("a set's prices read the same as a single card's, dates included", () => {
  const prices = pricesFromSetCard({
    ...row("Pikachu #84"),
    ungraded: { basis: "median", median_usd: 26, sales: 57, newest_sale_date: "2026-12-20" },
    graded: [
      { grader: "PSA", grade: "9", basis: "last", median_usd: 45, sales: 2, newest_sale_date: "2026-08-31" },
    ],
  });
  const read = readPokeInvestPsa({ id: "pi_1", name: "Pikachu #84" }, prices, null);
  assert.deepEqual(
    read.gradedPrices.map(({ grade, value, lastSoldAt }) => [grade, value, lastSoldAt]),
    [["PSA 9", 45, "2026-08-31"]],
  );
  assert.equal(read.rawQuote?.asOf, "2026-12-20");
});

test("sets that bring several wanted cards per call come first, then the most valuable singles", () => {
  const wanted = (count: number, priceUsd: number, prefix: string) =>
    Array.from({ length: count }, (_, index) => ({ slug: `${prefix}-${index}`, productId: index, priceUsd }));
  const needs: SetNeed[] = [
    { name: "SWSH07: Evolving Skies", language: "en", cards: 230, wanted: wanted(2, 900, "swsh7") },
    { name: "EX Dragon", language: "en", cards: 100, wanted: wanted(60, 20, "ex3") },
    { name: "Skyridge", language: "en", cards: 180, wanted: wanted(165, 50, "ecard3") },
    { name: "XY Promos", language: "en", cards: 200, wanted: wanted(1, 1_000, "xyp") },
    { name: "PCG4: Golden Sky, Silvery Ocean", language: "ja", cards: 58, wanted: wanted(28, 30, "ja") },
  ];
  const plan = planPurchases(needs, {
    "Pokemon Evolving Skies": { count: 444 },
    "Pokemon Skyridge": { count: 343 },
    "Pokemon Dragon": { count: 196 },
    "Pokemon Chinese Evolving Skies": { count: 10 },
  });
  assert.deepEqual(
    plan.map((entry) => (entry.set === null ? entry.slug : `${entry.set} ${entry.calls}`)),
    [
      "Pokemon Skyridge 35",
      "Japanese Golden Sky, Silvery Ocean 6",
      "Pokemon Dragon 20",
      "xyp-0",
      "swsh7-0",
      "swsh7-1",
    ],
  );
  assert.equal(setKey("EX Team Magma vs Team Aqua"), setKey("Pokemon Team Magma & Team Aqua"));
  assert.equal(setKey("Pokemon Base Set"), "baseset");
});

test("the month's calls last the month: visitors may run ahead of the pace, the fill may not", async () => {
  const day = (date: number) => Date.UTC(2027, 0, date, 12);
  assert.deepEqual([keyCallCeiling("fill", day(1)), keyCallCeiling("visitors", day(1))], [32, 282]);
  assert.deepEqual([keyCallCeiling("fill", day(31)), keyCallCeiling("visitors", day(31))], [950, 990]);

  process.env.POKEINVEST_API_KEY = "test";
  assert.equal(await takeLookup("calls", { nowMs: day(1) }), true);
  await noteKeyCalls(281, day(1));
  assert.deepEqual(await remainingLookups(day(1)), { search: true, answers: false, calls: true });
  assert.equal(await takeLookup("calls", { nowMs: day(1) }), true);
  assert.deepEqual(await remainingLookups(day(1)), { search: true, answers: false, calls: false });
  assert.equal(await takeLookup("calls", { nowMs: day(1) }), false);
  await noteKeyCalls(900, day(20));
  assert.equal(await keyCallsUsed(day(31)), 900);
  assert.equal(await takeKeyCalls(35, day(31)), true);
  assert.equal(await takeKeyCalls(35, day(31)), false, "never past what is kept for visitors");
  assert.equal(await keyCallsUsed(Date.UTC(2027, 1, 1)), 0, "a new month starts again");
});

test("the PSA sweep takes an even share of the day's searches, and a refusal outlasts midnight", async () => {
  const at = (hour: number) => Date.UTC(2027, 4, 5, hour, 30);
  assert.deepEqual([1, 7, 13, 18, 22, 23].map((hour) => 290 - searchesKeptFromSweep(at(hour))), [24, 96, 169, 170, 250, 250]);

  assert.equal(await takeLookup("search", { nowMs: at(22) }), true);
  await pauseLookups("search", 2.5 * 60 * 60_000, at(22));
  assert.equal(await takeLookup("search", { nowMs: at(23) }), false);
  assert.equal(await takeLookup("search", { nowMs: at(24) }), false, "PokeInvest asked for longer than the day");
  assert.equal(await takeLookup("search", { nowMs: at(48) }), true);
});

test("with a key, a card is asked for by TCGplayer's number and PokeInvest's own count is kept", async (t) => {
  process.env.POKEINVEST_API_KEY = "test-key";
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    asked.push(new URL(String(input)).pathname);
    assert.equal((init?.headers as Record<string, string>)["X-API-Key"], "test-key");
    return Response.json(
      { pokeinvest_id: "pi_1", name: "Pikachu #84", tcgplayer_id: "88074", graded: [] },
      { headers: { "x-calls-used": "41" } },
    );
  });
  const counted: number[] = [];
  const lookup = createPokeInvestLookup(0, () => [], {
    timeoutMs: 1_000,
    take: async () => true,
    refused: async () => undefined,
    counted: async (used) => void counted.push(used),
  });
  const opened = await lookup.openProduct(88074);
  assert.equal((await lookup.pickOpened(card("normal"), opened!, 88074))?.match.id, "pi_1");
  assert.deepEqual([asked, counted], [["/api/prices/88074"], [41]]);
});
