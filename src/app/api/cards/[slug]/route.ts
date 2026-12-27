import { NextResponse } from "next/server";

import { needsCatalogFactHydration } from "@/lib/card-catalog-facts";
import { getCardCatalogCached } from "@/lib/card-catalog";
import { cardSlugFromParam } from "@/lib/card-slug-param";
import { lookupBundledCardBySlug } from "@/lib/bundled-cards";
import { getCardBySlug } from "@/lib/cards";
import { sanitizePartialPreviewMarketCard } from "@/lib/grading-market-lookup";
import { startStoredRead, withStoredMarket } from "@/lib/market/stored-card-market.server";
import { isPokemonTcgPocketPrint } from "@/lib/pokemon-tcg/tcg-pocket";
import { readCachedResponse, writeCachedResponse } from "@/lib/server-response-cache";
import type { TcgCard } from "@/types/pokemon";

export const maxDuration = 60;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Successful card payloads are browser+edge cacheable. Short max-age lets the
// detail page reuse a warm catalog identity on back/forward without changing
// live market enrichment (/api/price + /api/grading-market stay separate).
// Failed/degraded lookups stay no-store so recovery is visible immediately.
const EDGE_CACHE_CONTROL =
  "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400";
const MEMORY_TTL_MS = 5 * 60_000;
/** A first live lookup answers within this, whatever it found, so the page shows prices in 5 seconds. */
const LIVE_ANSWER_MS = 3_200;

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
) {
  const until = Date.now() + LIVE_ANSWER_MS;
  const slug = cardSlugFromParam((await context.params).slug);
  // v3 prevents a previously cached, incomplete Japanese browse/index card
  // from masking the strict official-detail identity handoff below.
  const memoKey = `card:v9:${slug}`;
  const memoized = readCachedResponse<Record<string, unknown>>(memoKey);
  // An open card page with nothing stored waits here for its first live lookup.
  const isLive = new URL(request.url).searchParams.get("live") === "1";
  const read = isLive ? startStoredRead(slug) : undefined;
  let details: Promise<TcgCard | null> | undefined;
  const withMarket = async (found: TcgCard) => {
    const market = await withStoredMarket(sanitizePartialPreviewMarketCard(found), read);
    market.lookUpLater?.();
    if (isLive && market.lookUp) {
      return market.lookUp({ until, details });
    }
    const detailed = await details;
    return detailed
      ? withStoredMarket(sanitizePartialPreviewMarketCard(detailed), read)
      : market;
  };

  if (memoized) {
    const stored =
      memoized.card && typeof memoized.card === "object"
        ? await withMarket(memoized.card as TcgCard)
        : null;

    return NextResponse.json({ ...memoized, ...(stored ? { card: stored.card } : {}) }, {
      headers: {
        "Cache-Control": isLive || (stored && !stored.complete) ? "no-store" : EDGE_CACHE_CONTROL,
        "X-Memory-Cache": "hit",
      },
    });
  }

  let lookup: Awaited<ReturnType<typeof getCardCatalogCached>>;

  try {
    // Identity only. Magery sold-comp scrapes used to block this route for
    // 10–20s; /api/price and /api/grading-market refine market data after paint.
    const full = getCardCatalogCached(slug, false, { hydrateTimeoutMs: 2_000 });
    if (isLive) {
      // The print we already know is enough to ask for prices. Its missing facts can
      // take the full 2 seconds, and for new sets never come, so nothing waits for them.
      details = full.then(
        (found) => found.card,
        () => null,
      );
      const known = await getCardCatalogCached(slug, false, { hydrateTimeoutMs: 0 });
      lookup = known.card ? known : await full;
    } else {
      lookup = await full;
    }
  } catch (error) {
    console.error(`Card API lookup failed for "${slug}"`, error);
    const localCard = lookupBundledCardBySlug(slug) ?? getCardBySlug(slug);

    if (localCard && !isPokemonTcgPocketPrint(localCard)) {
      const stored = await withMarket(localCard);
      return NextResponse.json(
        { card: stored.card, source: "local", degraded: true },
        {
          headers: {
            "Cache-Control": "no-store",
          },
        },
      );
    }

    return NextResponse.json({ error: "Card lookup failed" }, { status: 503 });
  }

  const { card, lookupFailed, source } = lookup;

  if (lookupFailed && lookup.identityRetryable) {
    return NextResponse.json(
      {
        error: "Japanese card identity is temporarily unavailable",
        code: "JAPANESE_OFFICIAL_IDENTITY_RETRYABLE",
        retryable: true,
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (card && !isPokemonTcgPocketPrint(card)) {
    const stored = await withMarket(card);
    const payload = {
      card: stored.card,
      source: source ?? (getCardBySlug(slug) ? "local" : "live"),
    };
    const factsReady = !needsCatalogFactHydration(stored.card);
    if (factsReady) {
      writeCachedResponse(memoKey, payload, MEMORY_TTL_MS);
    }

    return NextResponse.json(payload, {
      headers: {
        // Prices missing because the database was slow must not be kept for an hour.
        "Cache-Control": !isLive && factsReady && stored.complete ? EDGE_CACHE_CONTROL : "no-store",
      },
    });
  }

  if (lookupFailed) {
    return NextResponse.json({ error: "Card lookup failed" }, { status: 503 });
  }

  return NextResponse.json({ error: "Card not found" }, { status: 404 });
}
