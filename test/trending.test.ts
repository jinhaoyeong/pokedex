import assert from "node:assert/strict";
import test from "node:test";

import {
  cardTrendingScore,
  cardWeekChange,
  formatWeekChangePercent,
  isStaticTrendingResponse,
  rankSearchResultsByTrending,
} from "../src/lib/trending";
import type { SearchResult, TcgCard } from "../src/types/pokemon";

const NOW = Date.parse("2026-09-01T12:00:00.000Z");

function card(partial: Partial<TcgCard> & Pick<TcgCard, "id" | "name" | "marketPriceUsd">): TcgCard {
  return {
    slug: partial.id,
    language: "en",
    languageLabel: "English",
    collectorNumber: partial.collectorNumber ?? "1",
    rarity: "Rare Holo",
    gradedPrices: [],
    recentSales: [],
    psaPopulation: {
      status: "ready",
      totalCertified: 0,
      grades: [],
      source: "test",
      fetchedAt: null,
    },
    priceHistory: [],
    sources: [],
    ...partial,
  } as TcgCard;
}

function result(partial: Partial<TcgCard> & Pick<TcgCard, "id" | "name" | "marketPriceUsd">): SearchResult {
  return {
    score: 0,
    matchReason: "Trending & Hot",
    card: card(partial),
  };
}

test("a modest modern mover outranks a flat vintage grail", () => {
  const mover = card({
    id: "sv8-247",
    name: "Pikachu ex SIR",
    marketPriceUsd: 24,
    weekMove: { percent: 1 / 3, basis: "observed", asOf: "2026-09-01" },
  });
  const grail = card({
    id: "base1-4",
    name: "Charizard",
    marketPriceUsd: 6500,
    weekMove: { percent: 0.003, basis: "observed", asOf: "2026-09-01" },
  });

  assert.ok(cardTrendingScore(mover, NOW) > cardTrendingScore(grail, NOW));

  const ranked = rankSearchResultsByTrending(
    [
      result({
        id: grail.id,
        name: grail.name,
        marketPriceUsd: grail.marketPriceUsd,
        weekMove: grail.weekMove,
      }),
      result({
        id: mover.id,
        name: mover.name,
        marketPriceUsd: mover.marketPriceUsd,
        weekMove: mover.weekMove,
      }),
    ],
    NOW,
  );

  assert.equal(ranked[0]?.card.id, "sv8-247");
});

test("cards below the trending price floor do not rank on noise", () => {
  const penny = card({
    id: "sv1-1",
    name: "Sprigatito",
    marketPriceUsd: 0.4,
    weekMove: { percent: 1, basis: "observed", asOf: "2026-09-01" },
  });

  assert.equal(cardTrendingScore(penny, NOW), 0);
});

test("week change reports the 7-day percent used to rank movers", () => {
  const mover = card({
    id: "sv8-247",
    name: "Pikachu ex SIR",
    marketPriceUsd: 24,
    weekMove: { percent: 1 / 3, basis: "observed", asOf: "2026-09-01" },
  });
  const change = cardWeekChange(mover);

  assert.ok(change);
  assert.equal(Math.round(change.percent * 100), 33);
  assert.equal(formatWeekChangePercent(change), "+33.3%");
});

test("only the bundled landing response is treated as a retryable static fallback", () => {
  const fallback = result({ id: "base1-4", name: "Charizard", marketPriceUsd: 500 });
  const live = { ...fallback, matchReason: "Live 7-day momentum" };

  assert.equal(isStaticTrendingResponse([fallback]), true);
  assert.equal(isStaticTrendingResponse([live]), false);
  assert.equal(isStaticTrendingResponse([]), false);
});

test("a gap between two marketplaces in the price history is not a 7-day move", () => {
  // Mew ex: TCGPlayer today against Cardmarket's 7-day average read as +72%.
  const mixed = card({
    id: "me2pt5-1",
    name: "Mew ex",
    marketPriceUsd: 172,
    priceHistory: [
      { date: "2026-08-25", value: 100 },
      { date: "2026-09-01", value: 172 },
    ],
  });

  assert.equal(cardWeekChange(mixed), null);
  assert.equal(formatWeekChangePercent(cardWeekChange(mixed)), null);
});

test("a catalog price history stays inside one marketplace", async () => {
  const { buildPriceHistory } = await import("../src/lib/pokemon-tcg-api");
  const print = { id: "sv8-247", name: "Pikachu ex", number: "247", set: { id: "sv8", name: "Surging Sparks" } };
  const cardmarket = { prices: { trendPrice: 100, avg1: 101, avg7: 99, avg30: 98 } };

  assert.equal(
    buildPriceHistory({
      ...print,
      tcgplayer: { prices: { holofoil: { market: 172 } } },
      cardmarket,
    } as never).length,
    1,
  );
  assert.equal(buildPriceHistory({ ...print, cardmarket } as never).length, 4);
});
