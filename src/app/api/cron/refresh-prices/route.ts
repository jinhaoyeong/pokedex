import { NextResponse } from "next/server";

import { cronAuthorized } from "@/lib/cron-auth.server";
import { refreshStoredPrices } from "@/lib/market/live-market-lookup.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Leaves room to save the last batch before the function is stopped. */
const WORK_MS = 42_000;

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await refreshStoredPrices({ forMs: WORK_MS });
    console.info("refresh-prices cron", result);
    return NextResponse.json(result);
  } catch (error) {
    console.error("refresh-prices cron failed", error);
    return NextResponse.json({ error: "Price refresh failed" }, { status: 500 });
  }
}
