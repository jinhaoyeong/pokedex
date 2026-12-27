import { NextResponse } from "next/server";

import { cronAuthorized } from "@/lib/cron-auth.server";
import { fillSlabData } from "@/lib/market/live-market-lookup.server";
import { hasPokeInvestKey } from "@/lib/market/pokeinvest-provider";
import { fillSlabDataWithKey } from "@/lib/market/slab-key-fill.server";
import { sweepSlabSummaries } from "@/lib/market/slab-sweep.server";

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

  const startedAt = Date.now();
  const failed = (what: string) => (error: unknown) => {
    console.error(`${what} failed`, error);
    return null;
  };
  const hasKey = hasPokeInvestKey();
  const filled = await (hasKey ? fillSlabDataWithKey : fillSlabData)({ forMs: WORK_MS }).catch(
    failed("The slab fill"),
  );
  // With a key the day's free searches are left over, and each answers for many cards at once.
  const swept = hasKey
    ? await sweepSlabSummaries({ forMs: startedAt + WORK_MS - Date.now() }).catch(failed("The PSA sweep"))
    : null;
  console.info("fill-slabs cron", { filled, swept });
  return NextResponse.json({ filled, swept }, { status: filled || swept ? 200 : 500 });
}
