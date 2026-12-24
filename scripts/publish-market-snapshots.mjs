#!/usr/bin/env node
/**
 * Copies crawled market snapshots to the Postgres database the deployed app
 * reads. Sends only what changed since the last run.
 *
 *   npm run crawl:publish
 *
 * Needs DATABASE_URL (in .env.local) and the market_snapshots table from
 * `npm run db:migrate`.
 */
import fs from "node:fs";

import nextEnv from "@next/env";

nextEnv.loadEnvConfig(process.cwd());

const { getDb, isDatabaseConfigured } = await import("../src/db/client.ts");
const { publishMarketSnapshots } = await import(
  "../src/lib/market/market-snapshot-publish.server.ts"
);
const { marketSnapshotDbPath, openMarketSnapshotDb } = await import(
  "../src/lib/market/market-snapshot-store.server.ts"
);

async function main() {
  if (!isDatabaseConfigured()) {
    throw new Error("DATABASE_URL is not set. Add the deployed app's database to .env.local.");
  }
  if (!fs.existsSync(marketSnapshotDbPath())) {
    throw new Error("Nothing to publish yet. Run npm run crawl:market first.");
  }
  const local = openMarketSnapshotDb();
  try {
    const sent = await publishMarketSnapshots(local, (done, total) =>
      console.log(`[publish] ${done}/${total}`),
    );
    console.log(`[publish] Done: ${sent} card(s) sent`);
  } finally {
    local.close();
    await getDb().$client.end({ timeout: 5 });
  }
}

main().catch((error) => {
  const cause = error.cause?.message ? ` (${error.cause.message})` : "";
  console.error(`[publish] ${error.message.split("\n")[0].slice(0, 300)}${cause}`);
  process.exit(1);
});
