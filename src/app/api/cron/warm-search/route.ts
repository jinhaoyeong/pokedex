import { NextResponse } from "next/server";

import { cronAuthorized } from "@/lib/cron-auth.server";
import { runWarmSearchJobs } from "@/lib/warm-search.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Hobby Vercel accounts reject cron expressions that fire more than once per day.
// Keep vercel.json at `0 6 * * *` (once daily, ~06:00 UTC).

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runWarmSearchJobs();
    console.info("warm-search cron", {
      planned: result.planned,
      warmed: result.warmed.length,
      skipped: result.skipped,
      failed: result.failed.length,
      elapsedMs: result.elapsedMs,
    });
    return NextResponse.json(result);
  } catch (error) {
    console.error("warm-search cron failed", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Warm search failed" },
      { status: 500 },
    );
  }
}
