import assert from "node:assert/strict";
import test from "node:test";

import {
  createPokeInvestLookup,
  matchPokeInvestCard,
  readPokeInvestPsa,
  type PokeInvestSearchCard,
} from "../src/lib/market/pokeinvest-provider";
import type { TcgCard } from "../src/types/pokemon";

const card = (partial: Partial<TcgCard>) =>
  ({
    language: "en",
    name: "Umbreon VMAX",
    collectorNumber: "215",
    setEnglishName: "Evolving Skies",
    finish: "holofoil",
    ...partial,
  }) as TcgCard;
const hit = (partial: Partial<PokeInvestSearchCard> = {}): PokeInvestSearchCard => ({
  id: "pi_12081",
  name: "Umbreon VMAX #215",
  number: "215",
  set: "Evolving Skies",
  type: "card",
  page_url: "https://www.pokeinvest.io/card/evolving-skies/umbreon-vmax-215",
  psa_10_usd: 3200,
  psa_population: 32457,
  ...partial,
});

// Shortened from the answers printed in PokeInvest's developer docs.
const prices = {
  pokeinvest_id: "pi_12081",
  graded: [
    { grader: "PSA", grade: "10", basis: "median" as const, median_usd: 3237.49, sales: 38, newest_sale: { date: "2026-12-15" } },
    { grader: "PSA", grade: "9", basis: "last" as const, median_usd: 1825, sales: 1, newest_sale: { date: "2026-12-13" } },
    { grader: "CGC", grade: "10", basis: "median" as const, median_usd: 2428, sales: 11 },
  ],
};
const census = {
  pokeinvest_id: "pi_12081",
  population: { psa_1: 101, psa_8: 1742, psa_9: 6801, psa_10: 22264, total: 32421 },
  psa_last_updated: "2026-12-18",
};

test("only the exact print in the right language matches", () => {
  const mew = card({ name: "Mew ex", collectorNumber: "205", setEnglishName: "151" });
  const results = [
    hit({ id: "metal", name: "Mew Ex [Metal] #205", number: "205", set: "Scarlet & Violet 151" }),
    hit({ id: "en", name: "Mew ex #205", number: "205", set: "Scarlet & Violet 151" }),
    hit({ id: "ja", name: "Mew EX #205", number: "205", set: "Japanese Scarlet & Violet 151" }),
    hit({ id: "ko", name: "Mew Ex #205", number: "205", set: "Korean Scarlet & Violet 151" }),
  ];
  assert.equal(matchPokeInvestCard(mew, results)?.id, "en");
  assert.equal(
    matchPokeInvestCard({ ...mew, language: "ja", name: "ミュウex", englishName: "Mew ex" }, results)?.id,
    "ja",
  );
  assert.equal(matchPokeInvestCard({ ...mew, language: "ja", englishName: undefined }, results), null);
});

test("a different set, number, variant or an ambiguous answer is not guessed", () => {
  assert.equal(matchPokeInvestCard(card({}), [hit({ set: "Evolving Skies 2" })]), null);
  assert.equal(matchPokeInvestCard(card({}), [hit({ number: "214" })]), null);
  assert.equal(matchPokeInvestCard(card({}), [hit(), hit({ id: "pi_2" })]), null);
  assert.equal(matchPokeInvestCard(card({ finish: "reverseHolofoil" }), [hit()]), null);
  const firstEdition = hit({ id: "first", name: "Umbreon VMAX [1st Edition] #215" });
  assert.equal(matchPokeInvestCard(card({}), [firstEdition, hit()])?.id, "pi_12081");
  assert.equal(
    matchPokeInvestCard(card({ finish: "firstEditionHolofoil" }), [firstEdition, hit()])?.id,
    "first",
  );
});

test("PSA prices and counts are read per grade, other graders are left out", () => {
  const psa = readPokeInvestPsa(hit(), prices, census);
  assert.deepEqual(
    psa.gradedPrices.map(({ grade, value, saleCount, confidence }) => ({ grade, value, saleCount, confidence })),
    [
      { grade: "PSA 10", value: 3237.49, saleCount: 38, confidence: "medium" },
      { grade: "PSA 9", value: 1825, saleCount: 1, confidence: "low" },
    ],
  );
  assert.equal(psa.population?.totalCertified, 32421);
  assert.deepEqual(psa.population?.grades.map((grade) => [grade.grade, grade.count]), [
    ["PSA 10", 22264],
    ["PSA 9", 6801],
    ["PSA 8", 1742],
    ["PSA 1", 101],
  ]);
  assert.equal(psa.population?.fetchedAt, "2026-12-18");
});

test("a spent allowance keeps the search totals and stops asking for detail", async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(new URL(url).pathname);
    return asked.at(-1) === "/api/search"
      ? Response.json({ cards: [hit()] })
      : Response.json({ error: "limit" }, { status: 429 });
  });

  const lookup = createPokeInvestLookup(0);
  const psa = await lookup(card({}));
  await lookup(card({}));
  assert.deepEqual(asked, ["/api/search", "/api/prices/pi_12081", "/api/search"]);
  assert.deepEqual(psa?.gradedPrices.map(({ grade, value }) => [grade, value]), [["PSA 10", 3200]]);
  assert.equal(psa?.population?.totalCertified, 32457);
  assert.deepEqual(psa?.population?.grades, []);
});
