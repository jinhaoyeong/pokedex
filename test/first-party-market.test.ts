import assert from "node:assert/strict";
import test from "node:test";

import { collectrProvider } from "../src/lib/price/providers/collectr";
import { fetchPublicPageText, PublicPageBlockedError } from "../src/lib/public-page-fetch";

test("sites that refuse automated reading are never asked in first-party mode", async (t) => {
  delete process.env.FIRST_PARTY_MARKET_ONLY;
  const asked = t.mock.method(globalThis, "fetch", async () => new Response(""));
  const logged = t.mock.method(console, "error", () => {});

  await assert.rejects(
    fetchPublicPageText("https://www.pricecharting.com/console/pokemon-delta-reign"),
    PublicPageBlockedError,
  );
  assert.equal(collectrProvider.isConfigured?.(), false);
  assert.equal(await collectrProvider.fetchPrice({ name: "Charizard" } as never), null);

  assert.equal(asked.mock.callCount(), 0);
  // The console error on the Dex came from logging this as a failure.
  assert.equal(logged.mock.callCount(), 0);
});
