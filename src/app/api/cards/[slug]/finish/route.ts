import { NextResponse } from "next/server";

import { getCardCatalogCached } from "@/lib/card-catalog";
import { parseCardFinishId } from "@/lib/card-finish";
import { cardSlugFromParam } from "@/lib/card-slug-param";
import { sanitizePartialPreviewMarketCard } from "@/lib/grading-market-lookup";
import { lookUpFinish } from "@/lib/market/stored-card-market.server";

export const maxDuration = 60;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const LIVE_ANSWER_MS = 3_200;

/** Grades, counts and sales of the finish chosen on an open card page, looked up the first time. */
export async function GET(request: Request, context: { params: Promise<{ slug: string }> }) {
  const until = Date.now() + LIVE_ANSWER_MS;
  const slug = cardSlugFromParam((await context.params).slug);
  const finish = parseCardFinishId(new URL(request.url).searchParams.get("finish"));
  if (!finish) {
    return NextResponse.json({ error: "finish is required" }, { status: 400 });
  }

  const headers = { "Cache-Control": "no-store" };
  try {
    const { card } = await getCardCatalogCached(slug, false, { hydrateTimeoutMs: 0 });
    const found =
      card && (await lookUpFinish(sanitizePartialPreviewMarketCard(card), finish, until - Date.now()));
    return found
      ? NextResponse.json(found, { headers })
      : NextResponse.json({ error: "Not sold in this finish" }, { status: 404, headers });
  } catch (error) {
    console.error(`Finish lookup failed for "${slug}"`, error);
    return NextResponse.json({ error: "Finish lookup failed" }, { status: 503, headers });
  }
}
