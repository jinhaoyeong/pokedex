import { NextResponse } from "next/server";

import { rebuildCatalogIndex } from "@/lib/catalog-search.server";
import { cronAuthorized } from "@/lib/cron-auth.server";
import { syncEnglishCatalog, syncJapaneseCatalog } from "@/lib/market/catalog-sync.server";
import { syncTcgplayerPrices } from "@/lib/market/tcgplayer-sync.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Leaves room to finish the set being read before the function is stopped. A second run two hours later carries on. */
const WORK_MS = 240_000;
const CATALOG_MS = 60_000;

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const startedAt = Date.now();
    // New cards first, because only cards we know can be priced. An outage there must not cost the prices.
    const catalog = await Promise.all(
      [syncEnglishCatalog, syncJapaneseCatalog].map((sync) =>
        sync({ forMs: CATALOG_MS }).catch((error: unknown) => {
          console.error("Completing the card catalog failed", error);
          return null;
        }),
      ),
    );
    const prices = await syncTcgplayerPrices({ forMs: WORK_MS - (Date.now() - startedAt) });
    // Every server that starts from now on searches the cards and prices just saved.
    const result = { ...prices, catalog, isSearchable: await rebuildCatalogIndex() };
    console.info("sync-prices cron", result);
    return NextResponse.json(result);
  } catch (error) {
    console.error("sync-prices cron failed", error);
    return NextResponse.json({ error: "Price sync failed" }, { status: 500 });
  }
}
