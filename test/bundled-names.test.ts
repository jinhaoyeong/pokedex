import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { rowToCard } from "../src/lib/pokemon-cards-index.server";
import { openInMemory } from "../src/lib/pokemon-name-db.server";

test("the bundled name file can be read where nothing can be written, as on the live site", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "names-"));
  const file = path.join(folder, "pokemon-names.sqlite");
  copyFileSync(path.join(process.cwd(), "data", "pokemon-names.sqlite"), file);
  chmodSync(file, 0o444);
  chmodSync(folder, 0o555);
  try {
    const row = openInMemory(file)
      .prepare("SELECT count(*) AS species FROM pokemon_species")
      .get() as { species: number };
    assert.ok(row.species > 1000);
  } finally {
    chmodSync(folder, 0o755);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a card is not saved with its Japanese name written twice", () => {
  const row = { cardId: "MC-502", slug: "ja--MC-502", languageCode: "ja", setId: "MC", setName: "MC", collectorNumber: "502" };
  assert.equal(rowToCard({ ...row, name: "ディアルガ", englishName: "ディアルガ" } as never).name, "ディアルガ");
  assert.equal(rowToCard({ ...row, name: "ディアルガ", englishName: "Dialga" } as never).name, "ディアルガ (Dialga)");
});
