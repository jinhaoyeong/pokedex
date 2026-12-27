import assert from "node:assert/strict";
import test from "node:test";

import { matchPokeInvestCard, setSearchQuery, type PokeInvestSearchCard } from "../src/lib/market/pokeinvest-provider";
import { listedSetName, setKey } from "../src/lib/market/pokeinvest-sets";
import { openSearches, ROWS_PER_SEARCH, type SweepCard, type SweepSet } from "../src/lib/market/slab-sweep";
import type { TcgCard } from "../src/types/pokemon";

const NOW = Date.parse("2026-12-27T00:00:00Z");
const at = "2026-12-26T00:00:00Z";

const cardAt = (number: number | string, partial: Partial<SweepCard> = {}): SweepCard => ({
  slug: `sv8-${number}`,
  name: "Pikachu",
  number: String(number),
  valueUsd: 1,
  isDue: true,
  hasReverse: false,
  ...partial,
});
const setOf = (cards: SweepCard[], partial: Partial<SweepSet> = {}): SweepSet => ({
  key: "slab-search:en:sv8",
  searchName: "Surging Sparks",
  isPart: false,
  isUnlikely: false,
  cards,
  progress: {},
  ...partial,
});
const numbered = (count: number) => Array.from({ length: count }, (_, index) => cardAt(index + 1));
const queries = (set: SweepSet) => openSearches(set, NOW).map((search) => search.query);

test("a set is asked for by name first, then in blocks that fit one answer", () => {
  assert.deepEqual(queries(setOf(numbered(60))), ["Surging Sparks"]);
  const next = queries(setOf(numbered(60), { progress: { "": { at, rows: ROWS_PER_SEARCH, own: 20 } } }));
  assert.ok(next.includes("Surging Sparks 1") && next.includes("Surging Sparks 6"));
  assert.equal(next.length, 9);
});

test("a block that would not fit is asked for in smaller ones, reverse holos counted", () => {
  const cards = Array.from({ length: 20 }, (_, index) => cardAt(100 + index, { hasReverse: true }));
  const progress = { "": { at, rows: ROWS_PER_SEARCH, own: 9 } };
  assert.deepEqual(queries(setOf(cards, { progress })), ["Surging Sparks 10", "Surging Sparks 11"]);
});

test("nothing is asked twice, and a full answer says the rest is not listed", () => {
  assert.deepEqual(queries(setOf(numbered(20), { progress: { "": { at, rows: 12, own: 12 } } })), []);
  assert.deepEqual(queries(setOf(numbered(20).map((card) => ({ ...card, isDue: false })))), []);
  const old = { "": { at: "2026-10-01T00:00:00Z", rows: 12, own: 12 } };
  assert.deepEqual(queries(setOf(numbered(20), { progress: old })), ["Surging Sparks"]);
});

test("a set the search does not know only has its valuable cards asked for by name", () => {
  const cards = [cardAt(5, { name: "Gengar", valueUsd: 90 }), cardAt(46, { name: "Ekans" })];
  const progress = {
    "": { at, rows: ROWS_PER_SEARCH, own: 0 },
    "4": { at, rows: ROWS_PER_SEARCH, own: 0 },
  };
  const fossil = setOf(cards, { searchName: "Fossil", progress });
  assert.deepEqual(queries(fossil), ["Gengar Fossil 5"]);
  assert.deepEqual(queries({ ...fossil, isUnlikely: true }), []);
});

test("the most valuable block comes with the highest score", () => {
  const cards = [...numbered(30), ...Array.from({ length: 9 }, (_, index) => cardAt(231 + index, { valueUsd: 200 }))];
  const progress = { "": { at, rows: ROWS_PER_SEARCH, own: 5 } };
  const searches = openSearches(setOf(cards, { progress }), NOW);
  const [best] = [...searches].sort((left, right) => right.score - left.score);
  assert.equal(best.block, "2");
});

const card = (partial: Partial<TcgCard>) =>
  ({ language: "en", name: "Pikachu", collectorNumber: "1", setId: "x", setEnglishName: "X", finish: "normal", ...partial }) as TcgCard;
const row = (partial: Partial<PokeInvestSearchCard>): PokeInvestSearchCard => ({
  id: "pi_1",
  name: "Pikachu #1",
  number: "1",
  set: "X",
  type: "card",
  ...partial,
});

test("a promo is only matched when its number says which series it is from", () => {
  const xy = card({ language: "ja", englishName: "Hoopa", collectorNumber: "155", setId: "XY-P", setEnglishName: "XY Promo" });
  const hoopa = row({ name: "Hoopa #155/XY-P", number: "155/XY-P", set: "Japanese Promo" });
  assert.equal(matchPokeInvestCard(xy, [hoopa])?.id, "pi_1");
  assert.equal(matchPokeInvestCard({ ...xy, setId: "SM-P", setEnglishName: "SM Promo" }, [hoopa]), null);
  assert.equal(setSearchQuery(xy), "Japanese Promo XY-P");

  const swsh = card({ collectorNumber: "SWSH020", setId: "swshp", setEnglishName: "SWSH Black Star Promos" });
  assert.ok(matchPokeInvestCard(swsh, [row({ number: "SWSH020", set: "Promo" })]));
  // Pikachu is number 27 of two promo series, so the number alone does not say which.
  const plain = card({ collectorNumber: "27", setId: "svp", setEnglishName: "SVP Black Star Promos" });
  assert.equal(matchPokeInvestCard(plain, [row({ number: "27", set: "Promo" })]), null);
});

test("sets PokeInvest files under another name are recognised", () => {
  const vault = card({ name: "Charizard-GX", collectorNumber: "SV49", setId: "sma", setEnglishName: "Hidden Fates Shiny Vault" });
  assert.ok(matchPokeInvestCard(vault, [row({ name: "Charizard GX #SV49", number: "SV49", set: "Hidden Fates" })]));
  const heart = card({ name: "Typhlosion", collectorNumber: "110", setId: "hgss1", setEnglishName: "HeartGold SoulSilver" });
  assert.ok(matchPokeInvestCard(heart, [row({ name: "Typhlosion Prime #110", number: "110", set: "HeartGold & SoulSilver" })]));
  const delta = card({ name: "Mewtwo δ", collectorNumber: "12", setId: "ex11", setEnglishName: "Delta Species" });
  assert.ok(matchPokeInvestCard(delta, [row({ name: "Mewtwo #12", number: "12", set: "Delta Species" })]));
  assert.equal(listedSetName({ setId: "mcd16", setEnglishName: "McDonald's Collection 2016" }), "McDonalds 2016");
  assert.equal(listedSetName({ setId: "SM12a", setEnglishName: "Tag Team GX All Stars" }), "Tag All Stars");
  assert.equal(setKey("Pokémon GO"), setKey("Go"));
  assert.notEqual(setKey("Base Set"), setKey("Base Set 2"));
});
