import assert from "node:assert/strict";
import test from "node:test";

import { findEnglishCard, readEnglishSetCards, readEnglishSets } from "../src/lib/pokemon-tcg/english-card-files";

const sets = [
  { id: "sv8", name: "Surging Sparks", series: "Scarlet & Violet", printedTotal: 191, total: 252, releaseDate: "2024/11/08" },
  { id: "sv8pt5", name: "Prismatic Evolutions", series: "Scarlet & Violet", printedTotal: 131, total: 180, releaseDate: "2025/01/17" },
];
const cards = [{ id: "sv8-1", name: "Exeggcute", number: "1" }, { id: "sv8-238", name: "Pikachu ex", number: "238" }];

function serve(answer: (url: string) => unknown) {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const body = answer(url);
    return body ? Response.json(body) : new Response("no", { status: 503 });
  }) as typeof fetch;
  return { asked, restore: () => void (globalThis.fetch = original) };
}

test("a failure is not remembered, and the live catalogs are asked instead", async () => {
  const net = serve(() => null);
  try {
    assert.equal(await findEnglishCard(["sv8-1"]), null);
    await assert.rejects(readEnglishSets());
    assert.ok(net.asked.every((url) => url.endsWith("sets/en.json")));
  } finally {
    net.restore();
  }
});

test("English cards come from the published files, with their set, and each file is read once", async () => {
  // The first host is down, so the second one answers.
  const net = serve((url) =>
    url.includes("jsdelivr") ? null : url.endsWith("sets/en.json") ? sets : url.endsWith("cards/en/sv8.json") ? cards : null,
  );
  try {
    const found = await findEnglishCard(["SV8-238", "sv8-999", "sv8-238"]);
    assert.deepEqual([found?.name, found?.set.name, found?.set.total], ["Pikachu ex", "Surging Sparks", 252]);
    assert.equal((await readEnglishSetCards(sets[0])).length, 2);
    // An id of no English set, such as a Japanese one, never starts a request.
    assert.equal(await findEnglishCard(["SV8a-12", "tcg1423-90036"]), null);
    assert.equal(net.asked.length, 4);
  } finally {
    net.restore();
  }
});
