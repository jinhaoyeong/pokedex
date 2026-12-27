import assert from "node:assert/strict";
import test from "node:test";

import { buildCatalogIndex, correctWord, plainNumber, searchCatalogIndex, type SearchPrint } from "@/lib/catalog-search";

const print = (name: string, number: string, set: [id: string, name: string, total?: number], more: Partial<SearchPrint> = {}): SearchPrint => ({
  slug: `${set[0]}-${number || name}`,
  language: "en",
  name,
  setName: set[1],
  printed: "",
  setId: set[0],
  setIds: [],
  number,
  totals: [set[2]],
  rarity: "Rare",
  year: 2020,
  value: 1,
  releasedAt: "2020-01-01",
  ...more,
});

const BASE: [string, string, number] = ["base1", "Base Set", 102];
const EXPEDITION: [string, string, number] = ["ecard1", "Expedition Base Set", 165];
const CROWN: [string, string, number] = ["swsh12pt5gg", "Crown Zenith Galarian Gallery", 70];
const PROMOS: [string, string] = ["tcg24172", "Unnumbered Promotional cards"];

const index = buildCatalogIndex([
  print("Charizard", "4", BASE, { value: 500 }),
  print("Mewtwo", "10", BASE, { value: 90 }),
  print("Pikachu", "58", BASE, { value: 9 }),
  print("Pikachu (Base Set)", "58", ["tcg2205", "Pikachu World Collection Promos"], { value: 900 }),
  print("Mew", "55", EXPEDITION, { value: 160 }),
  print("Farfetch'd", "27", BASE),
  print("Poké Ball", "137", ["swsh12pt5", "Crown Zenith", 159]),
  print("Professor's Research (Professor Juniper)", "23", ["cel25", "Celebrations", 25]),
  print("Origin Forme Dialga VSTAR", "GG68", CROWN, { setIds: ["swsh12.5gg"] }),
  print("Umbreon VMAX", "215", ["swsh7", "Evolving Skies", 203], { value: 1500 }),
  print("Umbreon VMAX", "95", ["swsh7", "Evolving Skies", 203], { value: 60 }),
  print("Pikachu", "SWSH020", ["swshp", "SWSH Black Star Promos"], { value: 5 }),
  print("Mewtwo ex", "151", ["me55", "30th Celebration", 200], { value: 2000 }),
  print("Bill's Transfer", "156", ["sv3pt5", "151", 165]),
  print("Team Rocket's Mewtwo ex", "81", ["sv10", "Destined Rivals", 182]),
  print("Machamp", "8", BASE, { value: 40 }),
  print("Machamp (Cosmos Holo)", "8", ["tcg2289", "Blister Exclusives"], { value: 80, isCopy: true }),
  print("Umbreon VMAX", "094", ["S6a", "Eevee Heroes", 69], { language: "ja", printed: "ブラッキーVMAX", value: 700 }),
  print("Pikachu", "025", ["SV2a", "Pokemon Card 151", 165], { language: "ja", printed: "ピカチュウ" }),
  print("Pokemon Illustrator", "", PROMOS, { language: "ja" }),
  print("Pikachu (Japanese)", "PW 5", ["tcg2205", "Pikachu World Collection Promos"], { value: 125, isCopy: true }),
]);
const found = (query: string, options = {}) => searchCatalogIndex(index, query, options).map((card) => card.slug);

test("a card is found by its number, with or without the set's size, in any spelling", () => {
  assert.deepEqual(found("mew 55"), ["ecard1-55"]);
  assert.deepEqual(found("55/165"), ["ecard1-55"]);
  assert.deepEqual(found("charizard 4/102"), ["base1-4"]);
  assert.deepEqual(found("charizard 004/102"), ["base1-4"]);
  assert.deepEqual(found("GG68"), ["swsh12pt5gg-GG68"]);
  assert.deepEqual(found("swsh020"), ["swshp-SWSH020"]);
  assert.deepEqual(found("swsh7 215"), ["swsh7-215"]);
  assert.equal(plainNumber("SWSH020"), plainNumber("swsh20"));
});

test("accents, apostrophes and small typing mistakes do not hide a card", () => {
  assert.deepEqual(found("farfetchd"), ["base1-27"]);
  assert.deepEqual(found("poke ball"), ["swsh12pt5-137"]);
  assert.deepEqual(found("professors research"), ["cel25-23"]);
  assert.deepEqual(found("bills transfer"), ["sv3pt5-156"]);
  assert.equal(correctWord(index, "charzard"), "charizard");
  assert.deepEqual(found("charzard"), ["base1-4"]);
});

test("a whole name comes before names that only start with it", () => {
  assert.deepEqual(found("mew"), ["ecard1-55"]);
  assert.equal(found("151")[0], "sv3pt5-156", "the set called 151 before a card with that number");
});

test("what is in brackets tells versions apart but is not the card's name", () => {
  assert.equal(found("base set")[0], "base1-4");
  assert.equal(found("base set").at(-1), "tcg2205-58");
  assert.deepEqual(found("machamp"), ["base1-8", "tcg2289-8"], "the card before its stamped copy");
  assert.deepEqual(found("machamp cosmos holo"), ["tcg2289-8"]);
});

test("the owner in a name is searched like a name", () => {
  assert.ok(found("team rocket").includes("sv10-81"));
});

test("extra words do not leave the page empty", () => {
  assert.equal(found("umbreon vmax alt art")[0], "swsh7-215");
  assert.equal(found("moonbreon")[0], "swsh7-215");
  assert.equal(found("charizard holo rare psa 10 mint")[0], "base1-4");
  assert.deepEqual(found("pikachu illustrator"), ["tcg24172-Pokemon Illustrator"]);
  assert.deepEqual(found("zzzzqqqq"), []);
});

test("a language can be asked for by word or by filter", () => {
  assert.deepEqual(found("pikachu jp"), ["SV2a-025"]);
  assert.deepEqual(found("Pikachu (Japanese) PW 5"), ["tcg2205-PW 5"], "unless the word is part of the card's name");
  assert.deepEqual(found("pikachu japanese"), ["SV2a-025", "tcg2205-PW 5"]);
  assert.deepEqual(found("umbreon vmax", { language: "ja" }), ["S6a-094"]);
  assert.deepEqual(found("ピカチュウ", { isJapaneseQuery: true }), ["SV2a-025"]);
});
