import "server-only";

import { and, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";

import { isDatabaseConfigured } from "@/db/client";
import { withCacheDb } from "@/db/safe-db";
import { marketLookupUsage } from "@/db/schema";
import { hasPokeInvestKey, type PokeInvestAllowance } from "@/lib/market/pokeinvest-provider";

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
const DAY_MS = 24 * 60 * 60_000;
/** From this hour the day's visitors have had their share, and the rest is free to use. */
export const LAST_HOURS_FROM_UTC = 22;

/**
 * Searches the PSA sweep leaves alone at this hour. It takes an even share of the
 * day as it goes, because PokeInvest's own day does not start at midnight UTC and
 * everything saved for the last hours was refused there.
 */
export function searchesKeptFromSweep(nowMs = Date.now()) {
  const hour = new Date(nowMs).getUTCHours();
  return hour >= LAST_HOURS_FROM_UTC
    ? SEARCHES_KEPT.fromDailyFill
    : Math.max(SEARCHES_KEPT.fromSearchPages, DAILY_LIMIT.search - Math.floor((DAILY_LIMIT.search * (hour + 1)) / 24));
}

/** With a free key every call except a search counts towards this, until the first of the month. */
const KEY_MONTHLY_CALLS = 1_000;
/** Kept unused, because our count can be a call or two behind PokeInvest's. */
const KEY_SPARE = 10;
/** What visitors can use ahead of an even pace, so a busy day does not leave them without. */
const KEY_VISITOR_LEAD = 250;
/** Left for visitors on the last day of a month, when the daily fill uses up the rest. */
const KEY_KEPT_FROM_FILL = 50;

const dayOf = (nowMs: number) => new Date(nowMs).toISOString().slice(0, 10);
const monthOf = (nowMs: number) => `${dayOf(nowMs).slice(0, 7)}-01`;

/**
 * How many of the month's calls may be gone by today. Both uses follow an even
 * pace: the fill takes what visitors left of it, and visitors may run ahead.
 */
export function keyCallCeiling(use: "visitors" | "fill", nowMs = Date.now()) {
  const now = new Date(nowMs);
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const evenPace = Math.floor((KEY_MONTHLY_CALLS * now.getUTCDate()) / daysInMonth);
  return use === "visitors"
    ? Math.min(KEY_MONTHLY_CALLS - KEY_SPARE, evenPace + KEY_VISITOR_LEAD)
    : Math.min(KEY_MONTHLY_CALLS - KEY_KEPT_FROM_FILL, evenPace);
}

/** Where a kind of request is counted, and up to where. */
function budgetFor(kind: PokeInvestAllowance, nowMs: number, keepSearches = 0) {
  return kind === "calls" && hasPokeInvestKey()
    ? { kind: "key", day: monthOf(nowMs), limit: keyCallCeiling("visitors", nowMs) }
    : { kind, day: dayOf(nowMs), limit: limitFor(kind, keepSearches) };
}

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
  return claim(budgetFor(kind, nowMs, keepSearches), 1, nowMs);
}

async function claim(
  { kind, day, limit }: { kind: string; day: string; limit: number },
  calls: number,
  nowMs: number,
) {
  if (!isDatabaseConfigured()) {
    const key = `${kind}:${day}`;
    const used = localUsage.get(key) ?? 0;
    localUsage.set(key, used + calls);
    return used + calls <= limit;
  }
  const claimed = await withCacheDb((db) =>
    db
      .insert(marketLookupUsage)
      .values({ kind, day, used: calls })
      .onConflictDoUpdate({
        target: [marketLookupUsage.kind, marketLookupUsage.day],
        set: { used: sql`${marketLookupUsage.used} + ${calls}` },
        setWhere: and(
          lte(marketLookupUsage.used, limit - calls),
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

/** How many of the month's calls are gone, or null when that is not known. */
export async function keyCallsUsed(nowMs = Date.now()): Promise<number | null> {
  const day = monthOf(nowMs);
  if (!isDatabaseConfigured()) {
    return localUsage.get(`key:${day}`) ?? 0;
  }
  const rows = await withCacheDb((db) =>
    db
      .select()
      .from(marketLookupUsage)
      .where(and(eq(marketLookupUsage.kind, "key"), eq(marketLookupUsage.day, day))),
  );
  const [row] = rows ?? [];
  return !rows || (row?.pausedUntil && row.pausedUntil.getTime() > nowMs) ? null : (row?.used ?? 0);
}

/** Claims calls for the daily fill. A set costs many at once and may run past the day's pace. */
export function takeKeyCalls(calls: number, nowMs = Date.now()): Promise<boolean> {
  const limit = KEY_MONTHLY_CALLS - KEY_KEPT_FROM_FILL;
  return claim({ kind: "key", day: monthOf(nowMs), limit }, calls, nowMs);
}

/** PokeInvest says with every answer how many calls it has counted, whoever made them. */
export async function noteKeyCalls(used: number, nowMs = Date.now()) {
  const day = monthOf(nowMs);
  if (!isDatabaseConfigured()) {
    localUsage.set(`key:${day}`, used);
    return;
  }
  await withCacheDb((db) =>
    db
      .insert(marketLookupUsage)
      .values({ kind: "key", day, used })
      .onConflictDoUpdate({
        target: [marketLookupUsage.kind, marketLookupUsage.day],
        set: { used },
      }),
  );
}

/** The source said no: every instance leaves it alone for as long as it asked. */
export async function pauseLookups(
  kind: PokeInvestAllowance,
  retryAfterMs: number | null,
  nowMs = Date.now(),
) {
  const untilMs = nowMs + (retryAfterMs ?? DEFAULT_PAUSE_MS);
  // Each day has a row of its own, and a pause can last into the next one.
  const rows = new Map<string, { kind: string; day: string }>();
  for (let at = nowMs; at < untilMs + DAY_MS; at += DAY_MS) {
    const { kind: counted, day } = budgetFor(kind, Math.min(at, untilMs));
    rows.set(day, { kind: counted, day });
  }
  if (!isDatabaseConfigured()) {
    for (const row of rows.values()) {
      localUsage.set(`${row.kind}:${row.day}`, Number.POSITIVE_INFINITY);
    }
    return;
  }
  const pausedUntil = new Date(untilMs);
  await withCacheDb((db) =>
    db
      .insert(marketLookupUsage)
      .values([...rows.values()].map((row) => ({ ...row, used: 0, pausedUntil })))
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
  const open = { search: true, answers: !hasPokeInvestKey(), calls: true };
  const budgets = (["search", "answers", "calls"] as const).map((use) => ({
    use,
    ...budgetFor(use, nowMs, keepSearches),
  }));
  if (!isDatabaseConfigured()) {
    for (const { use, kind, day, limit } of budgets) {
      open[use] &&= (localUsage.get(`${kind}:${day}`) ?? 0) < limit;
    }
    return open;
  }
  const rows = await withCacheDb((db) =>
    db.select().from(marketLookupUsage).where(inArray(marketLookupUsage.day, [dayOf(nowMs), monthOf(nowMs)])),
  );
  if (!rows) {
    return { search: false, answers: false, calls: false };
  }
  for (const row of rows) {
    const budget = budgets.find((entry) => entry.kind === row.kind && entry.day === row.day);
    const paused = row.pausedUntil !== null && row.pausedUntil.getTime() > nowMs;
    if (budget) {
      open[budget.use] &&= row.used < budget.limit && !paused;
    }
  }
  return open;
}
