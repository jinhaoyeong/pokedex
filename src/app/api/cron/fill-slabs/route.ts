import { NextResponse } from "next/server";

import { cronAuthorized } from "@/lib/cron-auth.server";
import { fillSlabData } from "@/lib/market/live-market-lookup.server";
import { hasPokeInvestKey } from "@/lib/market/pokeinvest-provider";
import { fillSlabDataWithKey } from "@/lib/market/slab-key-fill.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Leaves room to finish the card being looked up before the function is stopped. */
const WORK_MS = 240_000;
/** PokeInvest's daily limits start again at midnight UTC. */
const FIRST_HOUR_UTC = 22;

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // It spends what visitors left over, which is only known at the end of the day.
  if (process.env.NODE_ENV === "production" && new Date().getUTCHours() < FIRST_HOUR_UTC) {
    return NextResponse.json({ skipped: "Too early in the day" });
  }

  try {
    const fill = hasPokeInvestKey() ? fillSlabDataWithKey : fillSlabData;
    const result = await fill({ forMs: WORK_MS });
    console.info("fill-slabs cron", result);
    return NextResponse.json(result);
  } catch (error) {
    console.error("fill-slabs cron failed", error);
    return NextResponse.json({ error: "Slab fill failed" }, { status: 500 });
  }
}
