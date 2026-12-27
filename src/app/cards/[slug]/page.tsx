import type { Metadata } from "next";
import { Suspense } from "react";

import { CardDetailLoader } from "@/components/card/card-detail-loader";
import { CardDetailSkeleton } from "@/components/card/card-detail-skeleton";
import { getCardCatalogCached } from "@/lib/card-catalog";
import { cardSlugFromParam } from "@/lib/card-slug-param";
import { sanitizePartialPreviewMarketCard } from "@/lib/grading-market-lookup";
import { startStoredRead, withStoredMarket } from "@/lib/market/stored-card-market.server";
import type { TcgCard } from "@/types/pokemon";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function titleFromSlug(slug: string) {
  const [, id = slug] = slug.split("--");
  return id.replace(/-/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const slug = cardSlugFromParam((await params).slug);

  return {
    title: titleFromSlug(slug),
  };
}

async function CardDetailServer({ slug }: { slug: string }) {
  // Identity and stored prices only. A card nobody looked up yet asks for its live
  // prices once it is open, because this also runs for links loaded ahead of time.
  let initialCard: TcgCard | null = null;
  let lookupFailed = false;
  let initialNotFound = false;
  let needsLookup = false;

  // Asked for at once, so the stored prices are usually here before the identity is.
  const stored = startStoredRead(slug);

  try {
    const readMarket = (card: TcgCard) =>
      withStoredMarket(sanitizePartialPreviewMarketCard(card), stored);
    const withFacts = getCardCatalogCached(slug, false, { hydrateTimeoutMs: 1_500 });
    withFacts.catch(() => undefined);
    // Facts can take 1.5 seconds and for new sets never come. A card whose prices
    // still have to be looked up goes out at once, and its facts follow with them.
    const known = await getCardCatalogCached(slug, false, { hydrateTimeoutMs: 0 });
    const knownMarket = known.card ? await readMarket(known.card) : null;
    const lookup = knownMarket?.lookUp ? known : await withFacts;
    const market = lookup === known ? knownMarket : lookup.card && (await readMarket(lookup.card));
    if (market) {
      initialCard = market.card;
      needsLookup = Boolean(market.lookUp);
    }
    lookupFailed = lookup.lookupFailed;
    initialNotFound = !lookup.card && !lookup.lookupFailed;
  } catch (error) {
    console.error(`Card detail SSR lookup failed for "${slug}"`, error);
    lookupFailed = true;
  }

  return (
    <CardDetailLoader
      slug={slug}
      initialCard={initialCard}
      lookupFailed={lookupFailed}
      initialNotFound={initialNotFound}
      needsLookup={needsLookup}
    />
  );
}

export default async function CardDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const slug = cardSlugFromParam((await params).slug);

  return (
    <Suspense fallback={<CardDetailSkeleton />}>
      <CardDetailServer slug={slug} />
    </Suspense>
  );
}
