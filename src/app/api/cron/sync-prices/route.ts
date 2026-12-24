import { NextResponse } from "next/server";

import { cronAuthorized } from "@/lib/cron-auth.server";
import { syncTcgplayerPrices } from "@/lib/market/tcgplayer-sync.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Leaves room to finish the set being read before the function is stopped. The next run carries on. */
const WORK_MS = 240_000;

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await syncTcgplayerPrices({ forMs: WORK_MS });
    console.info("sync-prices cron", result);
    return NextResponse.json(result);
  } catch (error) {
    console.error("sync-prices cron failed", error);
    return NextResponse.json({ error: "Price sync failed" }, { status: 500 });
  }
}
