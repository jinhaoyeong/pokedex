import { NextResponse } from "next/server";

import { lookUpTilePrices } from "@/lib/market/live-market-lookup.server";
import { SEARCH_PAGE_SIZE } from "@/lib/search-constants";

export const maxDuration = 30;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const SLUG = /^[a-z0-9][a-z0-9.\-_!?]{1,60}$/i;

/** Current raw prices for the cards on one page of search results. */
export async function GET(request: Request) {
  const slugs = [
    ...new Set((new URL(request.url).searchParams.get("slugs") ?? "").split(",")),
  ]
    .filter((slug) => SLUG.test(slug))
    .slice(0, SEARCH_PAGE_SIZE);
  if (!slugs.length) {
    return NextResponse.json({ error: "slugs is required" }, { status: 400 });
  }

  const headers = { "Cache-Control": "no-store" };
  try {
    return NextResponse.json({ prices: await lookUpTilePrices(slugs) }, { headers });
  } catch (error) {
    console.error("Live prices for search results failed", error);
    return NextResponse.json({ prices: {} }, { headers });
  }
}
