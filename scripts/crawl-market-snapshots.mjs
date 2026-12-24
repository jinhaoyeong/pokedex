#!/usr/bin/env node
/**
 * Out-of-band market crawler. Stores raw price, 7-day move, slab prices,
 * population and recent sales per print in data/pokemon-market-snapshots.sqlite,
 * which Dex and card detail read without any network calls.
 *
 * Every card gets its PSA 10 price and PSA total. Prices and counts at every
 * grade and recent sales then go to the biggest movers and most valuable cards
 * until PokeInvest's daily allowance is used up, so a daily run keeps adding.
 * `npm run crawl:publish` copies the result to the deployed app's database.
 *
 * Resumable: every card is committed as it finishes, and cards tried within
 * the TTL are skipped. A host that refuses the crawler is left alone and the
 * refusal is recorded on the row.
 *
 *   npm run crawl:market                    50 highest-priority cards
 *   CRAWL_MAX=0 npm run crawl:market        the whole catalog (hours)
 *
 * Env:
 *   CRAWL_MAX          default 50   (0 = no limit)
 *   CRAWL_CONCURRENCY  default 2    (requests to one host still go one at a time)
 *   CRAWL_DELAY_MS     default 250  (minimum gap between requests to one host)
 *   CRAWL_LANG         default all  (en | ja | all)
 *   CRAWL_TTL_HOURS    default 20   (just under a day, so a daily run is never early)
 *   CRAWL_DETAIL_MAX   default 0    (cards to collect every grade and sales for; 0 = allowance;
 *                                  with a key: 30, because the site shares its 1,000 a month)
 *   POKEINVEST_API_KEY optional     (a monthly allowance in place of the daily one)
 */
import fs from "node:fs";
import path from "node:path";

import nextEnv from "@next/env";
import Database from "better-sqlite3";

import {
  createNetworkSources,
  createSetPrintsReader,
  runMarketCrawl,
  runSlabDetailCrawl,
  selectCrawlTargets,
} from "../src/lib/market/market-crawler.server.ts";
import { openMarketSnapshotDb } from "../src/lib/market/market-snapshot-store.server.ts";
import { createPokeInvestLookup } from "../src/lib/market/pokeinvest-provider.ts";

// Next loads .env.local for the app only, and the optional API keys live there.
nextEnv.loadEnvConfig(process.cwd());

const INDEX_PATH = path.join(process.cwd(), "data", "pokemon-cards-index.sqlite");

function numberFromEnv(name, fallback, minimum = 0) {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) {
    throw new Error(`${name} must be a number of at least ${minimum}, got "${raw}"`);
  }
  return value;
}

function describe(outcome) {
  if (outcome.status !== "ok") {
    return `${outcome.status}: ${outcome.error}`;
  }
  const { priceUsd, weekMove } = outcome.market;
  const move = weekMove
    ? `${weekMove.percent >= 0 ? "+" : ""}${(weekMove.percent * 100).toFixed(1)}% ${weekMove.basis}`
    : "no 7d move";
  return `$${priceUsd} (${move}), PSA ${outcome.psaStatus}`;
}

async function main() {
  const max = Math.floor(numberFromEnv("CRAWL_MAX", 50));
  const concurrency = Math.floor(numberFromEnv("CRAWL_CONCURRENCY", 2, 1));
  const delayMs = numberFromEnv("CRAWL_DELAY_MS", 250);
  const ttlHours = numberFromEnv("CRAWL_TTL_HOURS", 20);
  const detailMax = Math.floor(numberFromEnv("CRAWL_DETAIL_MAX", process.env.POKEINVEST_API_KEY ? 30 : 0));
  const language = process.env.CRAWL_LANG?.trim() || "all";
  if (!["en", "ja", "all"].includes(language)) {
    throw new Error(`CRAWL_LANG must be en, ja or all, got "${language}"`);
  }
  if (!fs.existsSync(INDEX_PATH)) {
    throw new Error("Missing cards index. Run npm run db:seed:cards-index first.");
  }

  const index = new Database(INDEX_PATH, { readonly: true, fileMustExist: true });
  const db = openMarketSnapshotDb();
  const targets = selectCrawlTargets(index, db, { language, ttlMs: ttlHours * 3_600_000, max });
  const pokeInvest = createPokeInvestLookup(delayMs, createSetPrintsReader(index));
  console.log(`[crawl] ${targets.length} card(s) due`);

  const stop = new AbortController();
  process.once("SIGINT", () => {
    console.log("\n[crawl] Finishing cards in flight. Run again to resume.");
    stop.abort();
  });

  const statuses = {};
  const psaStatuses = {};
  const psaErrors = new Set();
  const { done, stoppedBy } = await runMarketCrawl(db, targets, {
    concurrency,
    sources: createNetworkSources(delayMs, pokeInvest),
    signal: stop.signal,
    onOutcome(outcome, count) {
      statuses[outcome.status] = (statuses[outcome.status] ?? 0) + 1;
      if (outcome.psaStatus) {
        psaStatuses[outcome.psaStatus] = (psaStatuses[outcome.psaStatus] ?? 0) + 1;
      }
      if (outcome.psaStatus === "blocked" || outcome.psaStatus === "error") {
        psaErrors.add(outcome.error);
      }
      if (targets.length <= 50 || count % 50 === 0) {
        console.log(
          `[crawl] ${count}/${targets.length} ${outcome.slug} ${outcome.name}: ${describe(outcome)}`,
        );
      }
    },
  });
  console.log(`[crawl] Done: ${done} card(s)`, statuses, "PSA", psaStatuses);
  for (const error of psaErrors) {
    console.log(`[crawl] PSA source: ${error}`);
  }

  const detail = await runSlabDetailCrawl(db, pokeInvest, {
    max: detailMax,
    signal: stop.signal,
    onCard: (slug, got) =>
      console.log(`[crawl] detail ${slug}: ${Object.keys(got).filter((part) => got[part]).join(", ")}`),
  });
  console.log(
    `[crawl] Slab detail: ${detail.cards} card(s), prices ${detail.prices}, counts ${detail.census}, sales ${detail.sales}` +
      (detail.stoppedBy ? ` (stopped: ${detail.stoppedBy})` : ""),
  );
  index.close();
  db.close();
  if (stoppedBy) {
    console.log(`[crawl] Stopped early: ${stoppedBy}. Run again to resume.`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`[crawl] ${error.message}`);
  process.exit(1);
});
