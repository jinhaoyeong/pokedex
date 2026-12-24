import "server-only";

import { and, eq, isNull, lt, or, sql } from "drizzle-orm";

import { isDatabaseConfigured } from "@/db/client";
import { withCacheDb } from "@/db/safe-db";
import { marketLookupUsage } from "@/db/schema";
import type { PokeInvestAllowance } from "@/lib/market/pokeinvest-provider";

/**
 * PokeInvest's daily limits without a key: 300 searches and tool calls together,
 * 30 every-grade price answers and 50 other calls. The site has many server instances, possibly at
 * different addresses, so they share one count and the site as a whole stays
 * inside what one caller is allowed.
 */
const DAILY_LIMIT: Record<PokeInvestAllowance, number> = { search: 290, answers: 29, calls: 48 };
/** Searches each kind of background use leaves over, so opening a card can still look it up. */
export const SEARCHES_KEPT = { fromSearchPages: 120, fromDailyFill: 40 } as const;
const DEFAULT_PAUSE_MS = 60 * 60_000;

const dayOf = (nowMs: number) => new Date(nowMs).toISOString().slice(0, 10);

/** Only for a development machine without a database. */
const localUsage = new Map<string, number>();

function limitFor(kind: PokeInvestAllowance, keepSearches: number) {
  return DAILY_LIMIT[kind] - (kind === "search" ? keepSearches : 0);
}

/** Claims one request, or says there is none left. No answer from the database counts as none left. */
export async function takeLookup(
  kind: PokeInvestAllowance,
  { keepSearches = 0, nowMs = Date.now() } = {},
): Promise<boolean> {
  const day = dayOf(nowMs);
  const limit = limitFor(kind, keepSearches);
  if (!isDatabaseConfigured()) {
    const key = `${kind}:${day}`;
    const used = localUsage.get(key) ?? 0;
    localUsage.set(key, used + 1);
    return used < limit;
  }
  const claimed = await withCacheDb((db) =>
    db
      .insert(marketLookupUsage)
      .values({ kind, day, used: 1 })
      .onConflictDoUpdate({
        target: [marketLookupUsage.kind, marketLookupUsage.day],
        set: { used: sql`${marketLookupUsage.used} + 1` },
        setWhere: and(
          lt(marketLookupUsage.used, limit),
          or(
            isNull(marketLookupUsage.pausedUntil),
            lt(marketLookupUsage.pausedUntil, new Date(nowMs)),
          ),
        ),
      })
      .returning({ used: marketLookupUsage.used }),
  );
  return Boolean(claimed?.length);
}

/** The source said no: every instance leaves it alone for as long as it asked. */
export async function pauseLookups(
  kind: PokeInvestAllowance,
  retryAfterMs: number | null,
  nowMs = Date.now(),
) {
  if (!isDatabaseConfigured()) {
    localUsage.set(`${kind}:${dayOf(nowMs)}`, Number.POSITIVE_INFINITY);
    return;
  }
  const pausedUntil = new Date(nowMs + (retryAfterMs ?? DEFAULT_PAUSE_MS));
  await withCacheDb((db) =>
    db
      .insert(marketLookupUsage)
      .values({ kind, day: dayOf(nowMs), used: 1, pausedUntil })
      .onConflictDoUpdate({
        target: [marketLookupUsage.kind, marketLookupUsage.day],
        set: { pausedUntil },
      }),
  );
}

/** Which kinds of lookup can still be made, so a page never waits for one that cannot. */
export async function remainingLookups(
  nowMs = Date.now(),
  keepSearches = 0,
): Promise<Record<PokeInvestAllowance, boolean>> {
  const day = dayOf(nowMs);
  const open = { search: true, answers: true, calls: true };
  if (!isDatabaseConfigured()) {
    for (const kind of Object.keys(open) as PokeInvestAllowance[]) {
      open[kind] = (localUsage.get(`${kind}:${day}`) ?? 0) < limitFor(kind, keepSearches);
    }
    return open;
  }
  const rows = await withCacheDb((db) =>
    db.select().from(marketLookupUsage).where(eq(marketLookupUsage.day, day)),
  );
  if (!rows) {
    return { search: false, answers: false, calls: false };
  }
  for (const row of rows) {
    const kind = row.kind as PokeInvestAllowance;
    const paused = row.pausedUntil !== null && row.pausedUntil.getTime() > nowMs;
    open[kind] = row.used < limitFor(kind, keepSearches) && !paused;
  }
  return open;
}
