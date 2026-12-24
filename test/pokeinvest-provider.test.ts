import assert from "node:assert/strict";
import test from "node:test";

import {
  createPokeInvestLookup,
  isSetNumberingShared,
  matchPokeInvestCard,
  readPokeInvestPsa,
  readPokeInvestSales,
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
    { grader: "CGC", grade: "Pristine 10", basis: "last" as const, median_usd: 2900, sales: 1 },
    { grader: "ACE", grade: "10", basis: "last" as const, median_usd: 900, sales: 1 },
  ],
  population: { cgc_total: 254 },
  best_live_listing: {
    grade: "PSA 9",
    total_usd: 1650,
    url: "https://www.ebay.com/itm/1",
    checked_at: "2026-12-24T01:00:00Z",
  },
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

test("a Japanese card without an English name needs its species or its set's numbering to agree", () => {
  const ja = (partial: Partial<TcgCard>) =>
    card({ language: "ja", englishName: undefined, setEnglishName: "The Glory of Team Rocket", ...partial });
  const set = "Japanese Glory of Team Rocket";
  const mewtwo = ja({ name: "ロケット団のミュウツーex", collectorNumber: "114" });
  const named = (name: string, number: string) => hit({ id: name, name: `${name} #${number}`, number, set });

  assert.equal(matchPokeInvestCard(mewtwo, [named("Team Rocket's Mewtwo ex", "114")])?.id, "Team Rocket's Mewtwo ex");
  assert.equal(matchPokeInvestCard(mewtwo, [named("Mew ex", "114")]), null);
  assert.equal(matchPokeInvestCard(mewtwo, [named("Team Rocket's Mewtwo ex", "115")]), null);
  assert.equal(matchPokeInvestCard(mewtwo, [named("Team Rocket's Giovanni", "114")], true), null);

  // A Trainer has no species to compare, so the set's numbering has to be proven first.
  const giovanni = ja({ name: "ロケット団のサカキ", collectorNumber: "121" });
  const trainer = [named("Team Rocket's Giovanni", "121")];
  assert.equal(matchPokeInvestCard(giovanni, trainer), null);
  assert.equal(matchPokeInvestCard(giovanni, trainer, true)?.id, "Team Rocket's Giovanni");

  const prints = [
    { name: "ロケット団のミュウツーex", collectorNumber: "114" },
    { name: "ロケット団のニドキングex", collectorNumber: "116" },
    { name: "ロケット団のクロバットex", collectorNumber: "117" },
  ];
  const listed = [
    named("Team Rocket's Mewtwo ex", "114"),
    named("Team Rocket's Nidoking ex", "116"),
    named("Team Rocket's Crobat ex", "117"),
  ];
  assert.equal(isSetNumberingShared(giovanni, prints, listed), true);
  assert.equal(isSetNumberingShared(giovanni, prints, listed.slice(1)), false);
  assert.equal(isSetNumberingShared(giovanni, prints, [...listed.slice(0, 2), named("Pikachu", "117")]), false);
});

test("prices are read per grade for the graders the app knows", () => {
  const psa = readPokeInvestPsa(hit(), prices, census);
  assert.deepEqual(
    psa.gradedPrices.map(({ grade, value, saleCount, confidence }) => ({ grade, value, saleCount, confidence })),
    [
      { grade: "PSA 10", value: 3237.49, saleCount: 38, confidence: "medium" },
      { grade: "PSA 9", value: 1825, saleCount: 1, confidence: "low" },
      { grade: "CGC 10", value: 2428, saleCount: 11, confidence: "medium" },
      { grade: "CGC 10 Pristine", value: 2900, saleCount: 1, confidence: "low" },
    ],
  );
  assert.equal(psa.cgcTotal, 254);
  assert.deepEqual(
    [psa.lowestListing?.priceUsd, psa.lowestListing?.grade, psa.lowestListing?.source],
    [1650, "PSA 9", "eBay"],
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

test("sales keep how and where they sold, without held or unknown-grader rows", () => {
  const sale = { date: "2026-12-15", price_usd: 3100, platform: "Heritage", sale_type: "auction", title: "Umbreon", url: "https://comics.ha.com/1", grader: "PSA", grade: "10", status: "counted" };
  const sales = readPokeInvestSales(hit(), {
    sales: [
      sale,
      { ...sale, grader: null, grade: null, platform: "TCGplayer", sale_type: "marketplace", url: null, outlier: true },
      { ...sale, status: "held" },
      { ...sale, grader: "ACE" },
      { ...sale, price_usd: 0 },
    ],
  });
  assert.deepEqual(
    sales.map(({ condition, source, saleType, listingUrl, warning }) => [condition, source, saleType, listingUrl, Boolean(warning)]),
    [
      ["PSA 10", "Heritage", "auction", "https://comics.ha.com/1", false],
      ["Ungraded", "TCGplayer", "marketplace", undefined, true],
    ],
  );
});

test("a refused search ends searching for the run and is not read as unlisted", async (t) => {
  let asked = 0;
  t.mock.method(globalThis, "fetch", async () => {
    asked += 1;
    return Response.json({ error: "300 keyless calls a day" }, { status: 429 });
  });
  const lookup = createPokeInvestLookup(0);
  await assert.rejects(lookup.find(card({})), /used up/);
  await assert.rejects(lookup.find(card({ setEnglishName: "Lost Origin" })), /used up/);
  assert.equal(asked, 1);
});

test("one set search answers for several cards, and spent allowances are asked about once", async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(new URL(url).pathname);
    return asked.at(-1) === "/api/search"
      ? Response.json({ cards: [hit(), hit({ id: "pi_2", name: "Umbreon V #189", number: "189" })] })
      : Response.json({ error: "limit" }, { status: 429 });
  });
  const key = process.env.POKEINVEST_API_KEY;
  delete process.env.POKEINVEST_API_KEY;
  t.after(() => {
    if (key) process.env.POKEINVEST_API_KEY = key;
  });

  const lookup = createPokeInvestLookup(0);
  const match = await lookup.find(card({}));
  assert.equal(match?.id, "pi_12081");
  assert.equal((await lookup.find(card({ name: "Umbreon V", collectorNumber: "189" })))?.id, "pi_2");
  assert.deepEqual(asked, ["/api/search"]);

  const all = { prices: true, census: true, sales: true };
  assert.equal(lookup.canCollect(all), true);
  assert.deepEqual(await lookup.collect(match!, all), { prices: null, census: null, sales: null });
  // A refused count is asked for once more as a tool call, which spends the search allowance.
  assert.deepEqual(asked.slice(1), ["/api/population/pi_12081", "/mcp", "/api/price"]);
  assert.equal(lookup.canCollect(all), false);

  const summary = readPokeInvestPsa(match!, null, null);
  assert.deepEqual(summary.gradedPrices.map(({ grade, value }) => [grade, value]), [["PSA 10", 3200]]);
  assert.equal(summary.population?.totalCertified, 32457);
  assert.deepEqual(summary.population?.grades, []);
});
