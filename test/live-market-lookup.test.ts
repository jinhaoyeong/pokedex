import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { isLookingUp, lookUpTilePrices } from "../src/lib/market/live-market-lookup.server";
import { openMarketSnapshotDb, readSnapshots } from "../src/lib/market/market-snapshot-store.server";
import { withStoredMarket } from "../src/lib/market/stored-card-market.server";
import type { TcgCard } from "../src/types/pokemon";

delete process.env.DATABASE_URL;
delete process.env.POKEINVEST_API_KEY;
delete process.env.LIVE_MARKET_LOOKUPS;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-lookup-"));
let run = 0;
beforeEach(() => {
  run += 1;
  process.env.MARKET_SNAPSHOT_DB_PATH = path.join(tempDir, `snapshots-${run}.sqlite`);
  openMarketSnapshotDb().close();
});
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function pageCard(number: string, name: string): TcgCard {
  return {
    id: `sv8-${number}`,
    slug: `sv8-${number}`,
    language: "en",
    name,
    collectorNumber: number,
    rarity: "Special Illustration Rare",
    supertype: "Pokémon",
    types: [],
    setId: "sv8",
    setCode: "SV8",
    setName: "Surging Sparks",
    setPrintedTotal: 191,
    image: "https://images.pokemontcg.io/sv8/1.png",
    marketPriceUsd: 12,
    psaPopulation: { status: "pending", totalCertified: null, grades: [], source: "", note: "" },
    priceHistory: [],
    gradedPrices: [],
    recentSales: [],
    sources: [],
  } as unknown as TcgCard;
}

type Print = { number: string; name: string };

/** Both sources, answering for the given prints. `slabs` false: PokeInvest's day is used up. */
function mockSources(t: TestContext, prints: Print[], slabs = true, slabDelayMs = 0) {
  const asked: string[] = [];
  const id = (number: string) => `pi_${number}`;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(url.pathname);
    if (url.pathname.endsWith("/en/sets")) {
      return Response.json([{ id: "sv08" }]);
    }
    if (url.pathname.endsWith("/en/sets/sv08")) {
      return Response.json({
        cards: ["238", "239", "240", "241", "242"].map((localId) => ({
          id: `sv08-${localId}`,
          localId,
          name: { "238": "Pikachu ex", "239": "Milotic ex" }[localId] ?? "Hydreigon ex",
        })),
      });
    }
    const print = prints.find(({ number }) => url.pathname.endsWith(`/sv08-${number}`));
    if (print) {
      return Response.json({
        id: `sv08-${print.number}`,
        localId: print.number,
        name: print.name,
        variants: { holo: true },
        set: { id: "sv08", name: "Surging Sparks", cardCount: { official: 191, total: 252 } },
        pricing: {
          tcgplayer: {
            unit: "USD",
            updated: new Date().toISOString(),
            holofoil: { marketPrice: 120 },
          },
        },
      });
    }
    if (url.hostname !== "www.pokeinvest.io") {
      return new Response(null, { status: 404 });
    }
    if (slabDelayMs) {
      await sleep(slabDelayMs);
    }
    if (!slabs) {
      return Response.json({ error: "limit" }, { status: 429, headers: { "retry-after": "3600" } });
    }
    if (url.pathname === "/mcp") {
      const { name, arguments: asks } = JSON.parse(String(init?.body)).params;
      const found = prints.find((entry) => String(asks.card).includes(entry.number));
      return Response.json({
        result:
          found && name === "get_card_prices"
            ? {
                structuredContent: {
                  pokeinvest_id: id(found.number),
                  name: `${found.name} #${found.number}`,
                  set_name: "Pokemon Surging Sparks",
                  graded: ["10", "9", "8", "7"].map((grade, index) => ({
                    grader: "PSA",
                    grade,
                    median_usd: [500, 150, 90, 60][index],
                    sales: 12,
                  })),
                  population: { psa_total: 1000 },
                },
              }
            : { isError: true, structuredContent: { error: "No such card" } },
      });
    }
    if (url.pathname === "/api/search") {
      return Response.json({
        cards: prints.map(({ number, name }) => ({
          id: id(number),
          name: `${name} #${number}`,
          number,
          set: "Surging Sparks",
          type: "card",
          psa_10_usd: 480,
          psa_population: 1000,
        })),
      });
    }
    const wanted = url.searchParams.get("q") ?? url.pathname.split("/").at(-1)!;
    return Response.json({
      pokeinvest_id: wanted,
      card: { id: wanted },
      graded: [
        { grader: "PSA", grade: "10", median_usd: 500 },
        { grader: "PSA", grade: "9", median_usd: 150 },
        { grader: "PSA", grade: "8", median_usd: 90 },
      ],
      population: { psa_10: 760, psa_9: 200, psa_8: 40, total: 1000 },
      sales: [],
    });
  });
  return asked;
}

const slabRows = (card: TcgCard) => card.gradedPrices.filter((price) => price.grade !== "Ungraded");

test("opening a card nobody looked up shows every grade at once, and only the first visit asks", async (t) => {
  const asked = mockSources(t, [{ number: "238", name: "Pikachu ex" }]);
  const card = pageCard("238", "Pikachu ex");

  const first = await withStoredMarket(card);
  assert.equal(first.complete, false);
  assert.deepEqual(slabRows(first.card), [], "no estimate may stand in while the lookup runs");

  const shown = await first.lookUp!();
  assert.equal(shown.complete, true);
  assert.equal(shown.card.marketPriceUsd, 120);
  assert.deepEqual(
    ["PSA 10", "PSA 9", "PSA 8", "PSA 7"].map(
      (grade) => slabRows(shown.card).find((price) => price.grade === grade)?.value,
    ),
    [500, 150, 90, 60],
  );
  assert.equal(asked.includes("/api/search"), false, "opening the card by name already answered");
  const compared = shown.card.marketQuotes?.map((quote) => [quote.source, quote.priceUsd]);
  assert.deepEqual(compared, [["TCGplayer", 120]]);
  const again = await withStoredMarket(shown.card);
  assert.equal(again.card.marketQuotes?.length, 1, "quotes from an earlier view are replaced, not added to");
  assert.equal(shown.card.psaPopulation.totalCertified, 1000);
  assert.ok(slabRows(shown.card).every((price) => price.evidenceType !== "estimate"));

  const requests = asked.length;
  const second = await withStoredMarket(card);
  assert.equal(second.lookUp, undefined);
  assert.equal(second.card.marketPriceUsd, 120);
  assert.equal(slabRows(second.card).length, slabRows(shown.card).length);
  assert.equal(asked.length, requests);
});

test("a slow first lookup stops holding the page at its limit, guesses nothing, and is stored for the next visit", async (t) => {
  mockSources(t, [{ number: "242", name: "Hydreigon ex" }], true, 500);
  const card = pageCard("242", "Hydreigon ex");

  const startedAt = Date.now();
  const shown = await (await withStoredMarket(card)).lookUp!({
    until: startedAt + 250,
    details: new Promise(() => undefined),
  });
  assert.ok(Date.now() - startedAt < 450, "neither the prices nor the missing facts may hold the page longer");
  assert.equal(shown.complete, false);
  assert.deepEqual(slabRows(shown.card), []);
  // The page waits for as long as this says so, even when the lookup spent the last call allowed.
  assert.equal(isLookingUp(card, undefined), true);

  let next = await withStoredMarket(card);
  for (let tries = 0; next.lookUp && tries < 40; tries += 1) {
    await sleep(100);
    next = await withStoredMarket(card);
  }
  assert.equal(next.lookUp, undefined);
  assert.equal(isLookingUp(card, undefined), false);
  assert.ok(slabRows(next.card).some((price) => price.grade === "PSA 10" && price.value === 500));
});

test("facts about the print that arrive during its first lookup are shown with the prices", async (t) => {
  mockSources(t, [{ number: "238", name: "Pikachu ex" }]);
  const card = pageCard("238", "Pikachu ex");
  const shown = await (await withStoredMarket(card)).lookUp!({
    details: Promise.resolve({ ...card, stage: "Basic", dexIds: [25], marketPriceUsd: 9 }),
  });
  assert.equal(shown.card.stage, "Basic");
  assert.equal(shown.card.marketPriceUsd, 120, "the prices come from the lookup, not from the facts");
  assert.ok(slabRows(shown.card).some((price) => price.grade === "PSA 10" && price.value === 500));
});

test("a page of results looks up only what is not stored, with one slab search", async (t) => {
  const asked = mockSources(t, [{ number: "239", name: "Milotic ex" }]);
  await (await withStoredMarket(pageCard("239", "Milotic ex"))).lookUp!();
  asked.length = 0;

  const prices = await lookUpTilePrices(["sv8-239"]);
  assert.equal(prices["sv8-239"]?.priceUsd, 120);
  assert.deepEqual(asked, []);
});

test("once the day's allowance is used up, the live price still comes and nothing waits for slabs", async (t) => {
  const asked = mockSources(t, [{ number: "240", name: "Hydreigon ex" }, { number: "241", name: "Hydreigon ex" }], false);
  const refused = await (await withStoredMarket(pageCard("240", "Hydreigon ex"))).lookUp!();
  assert.equal(refused.complete, true);
  assert.equal(refused.card.marketPriceUsd, 120);
  assert.ok(slabRows(refused.card).every((price) => price.evidenceType === "estimate"));
  assert.equal(asked.filter((pathname) => pathname === "/api/search" || pathname === "/mcp").length, 1);

  // The next card asks for its raw price only.
  asked.length = 0;
  const next = await (await withStoredMarket(pageCard("241", "Hydreigon ex"))).lookUp!();
  assert.equal(next.card.marketPriceUsd, 120);
  assert.equal(asked.some((pathname) => pathname.startsWith("/api/") || pathname === "/mcp"), false);
  // A refusal is not an answer: the card is asked about again when there is allowance.
  assert.equal(readSnapshots(["sv8-241"]).get("sv8-241")?.psaCheckedAt, null);

  // And with the raw price stored, its page does not wait for anything.
  assert.equal((await withStoredMarket(pageCard("241", "Hydreigon ex"))).lookUp, undefined);
});

test("a Japanese card is not looked up, or marked as checked, while its English name cannot be known", async (t) => {
  const asked = mockSources(t, [{ number: "201", name: "Charizard ex" }]);
  // The live site has no names file, and here no database to read the list from.
  const names = globalThis as { __pokedexNamesSqlite?: unknown };
  const opened = names.__pokedexNamesSqlite;
  names.__pokedexNamesSqlite = undefined;
  t.after(() => {
    names.__pokedexNamesSqlite = opened;
  });
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (file: fs.PathLike) =>
    String(file).endsWith("pokemon-names.sqlite") ? false : exists(file),
  );

  const slug = "ja--SV2a-201";
  const market = await withStoredMarket({
    ...pageCard("201", "リザードンex"),
    id: "SV2a-201",
    slug,
    language: "ja",
    setId: "SV2a",
  });
  assert.equal(market.lookUp, undefined);
  await lookUpTilePrices([slug]);
  assert.deepEqual(asked, []);
  assert.equal(readSnapshots([slug]).size, 0);
});
