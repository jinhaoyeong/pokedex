"use client";

import { useEffect, useState } from "react";

import { CardDetailSkeleton } from "@/components/card/card-detail-skeleton";
import { CardDetailUnavailable } from "@/components/card/card-detail-unavailable";
import { CardDetailView } from "@/components/card/card-detail-view";
import {
  getCachedClientCard,
  getStashedCardForNavigation,
  warmClientCardCache,
} from "@/lib/client-catalog-cache";
import { mergeCatalogCard, withLookedUpMarket, withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { sanitizePartialPreviewMarketCard } from "@/lib/grading-market-lookup";
import type { TcgCard } from "@/types/pokemon";

/** A little over the server's own limit for a live lookup. */
const LOOKUP_TIMEOUT_MS = 3_800;
/** However slowly the page itself arrived, its prices are not kept back longer than this. */
const OPENING_LIMIT_MS = 4_700;
const SHORTEST_LOOKUP_MS = 1_500;

function lookupTimeLeft() {
  const [loaded] = performance.getEntriesByType("navigation");
  // The browser's clock started with this page only if it was opened directly.
  const spentMs = loaded?.name === window.location.href ? performance.now() : 0;
  return Math.max(SHORTEST_LOOKUP_MS, Math.min(LOOKUP_TIMEOUT_MS, OPENING_LIMIT_MS - spentMs));
}

type LoadState =
  | { status: "loading" }
  /** The print is known and its first live lookup is running. */
  | { status: "looking_up"; card: TcgCard }
  | { status: "ready"; card: TcgCard }
  | { status: "unavailable" }
  | { status: "not_found" };

function resolveInitialState({
  initialCard,
  lookupFailed,
  initialNotFound,
  needsLookup,
}: {
  initialCard: TcgCard | null;
  lookupFailed: boolean;
  initialNotFound: boolean;
  needsLookup: boolean;
}): LoadState {
  if (initialCard) {
    return {
      status: needsLookup ? "looking_up" : "ready",
      card: sanitizePartialPreviewMarketCard(initialCard),
    };
  }

  if (initialNotFound) {
    return { status: "not_found" };
  }

  if (lookupFailed) {
    return { status: "loading" };
  }

  return { status: "loading" };
}

export function CardDetailLoader({
  slug,
  initialCard = null,
  lookupFailed = false,
  initialNotFound = false,
  needsLookup = false,
}: {
  slug: string;
  initialCard?: TcgCard | null;
  lookupFailed?: boolean;
  initialNotFound?: boolean;
  /** Nothing is stored for this card yet, so its prices are looked up now. */
  needsLookup?: boolean;
}) {
  const [state, setState] = useState<LoadState>(() =>
    resolveInitialState({ initialCard, lookupFailed, initialNotFound, needsLookup }),
  );

  useEffect(() => {
    if (initialNotFound) {
      return;
    }

    const controller = new AbortController();

    // Browser caches are intentionally read after hydration. Reading them in
    // the useState initializer makes the client render a card while the server
    // rendered the skeleton, producing a hydration mismatch.
    // They only stand in when the server sent no card: its copy has the newest
    // stored prices, and replacing it made them vanish and come back.
    const clientCard = initialCard
      ? null
      : (getStashedCardForNavigation(slug) ?? getCachedClientCard(slug));
    if (clientCard) {
      queueMicrotask(() => {
        if (!controller.signal.aborted) {
          setState((current) =>
            current.status === "ready"
              ? current
              : { status: "ready", card: withoutSlabMarket(clientCard) },
          );
        }
      });
    }

    if (initialCard && !needsLookup) {
      warmClientCardCache(slug, sanitizePartialPreviewMarketCard(initialCard));
    }

    // Prefer HTTP cache for catalog identity (API sets max-age). Market panels
    // still refresh independently via /api/price and /api/grading-market.
    fetch(`/api/cards/${encodeURIComponent(slug)}${needsLookup ? "?live=1" : ""}`, {
      cache: needsLookup ? "no-store" : "default",
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(needsLookup ? lookupTimeLeft() : 10_000),
      ]),
    })
      .then(async (response) => {
        if (response.status === 404) {
          return { status: "not_found" as const };
        }

        if (!response.ok) {
          return { status: "unavailable" as const };
        }

        const payload = (await response.json()) as { card?: TcgCard };
        if (!payload.card) {
          return { status: "not_found" as const };
        }

        const sanitizedCard = sanitizePartialPreviewMarketCard(payload.card);
        warmClientCardCache(slug, sanitizedCard);

        return { status: "ready" as const, card: sanitizedCard };
      })
      .then((next) => {
        if (controller.signal.aborted) {
          return;
        }

        setState((current) => {
          if (current.status === "looking_up") {
            return {
              status: "ready",
              card:
                next.status === "ready"
                  ? withLookedUpMarket(current.card, next.card)
                  : current.card,
            };
          }

          if (next.status === "not_found") {
            return current.status === "ready" ? current : next;
          }

          if (next.status === "unavailable") {
            return current.status === "ready" ? current : next;
          }

          if (current.status === "ready" && next.status === "ready") {
            const card = mergeCatalogCard(current.card, next.card);
            return card === current.card ? current : { status: "ready", card };
          }

          return next;
        });
      })
      .catch((error) => {
        if (controller.signal.aborted) {
          return;
        }

        setState((current) =>
          "card" in current
            ? { status: "ready", card: current.card }
            : { status: "unavailable" },
        );
      });

    return () => {
      controller.abort();
    };
  }, [slug, initialCard, initialNotFound, lookupFailed, needsLookup]);

  if (state.status === "loading") {
    return <CardDetailSkeleton />;
  }

  if (state.status === "looking_up") {
    return <CardDetailSkeleton card={state.card} />;
  }

  if (state.status === "unavailable") {
    return <CardDetailUnavailable />;
  }

  if (state.status === "not_found") {
    return (
      <main className="app-main app-frame flex min-h-screen w-full flex-col gap-6">
        <h1 className="text-2xl font-bold text-white">Card not found</h1>
        <p className="text-slate-400">No catalog record matched this card link.</p>
      </main>
    );
  }

  return <CardDetailView card={state.card} />;
}
