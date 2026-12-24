#!/usr/bin/env node
/**
 * Builds data/pokemon-cards-index.sqlite with English + Japanese card identities (1998-2026).
 * Run: npm run db:seed:cards-index
 *      npm run db:seed:cards-index -- --missing   (only sets the current index lacks)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { isPokemonTcgPocketSet } from "./lib/tcg-pocket.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SETS_DB_PATH = path.join(ROOT, "data", "pokemon-sets.sqlite");
const OUT_DB_PATH = path.join(ROOT, "data", "pokemon-cards-index.sqlite");
const POKEMON_TCG_API_BASE = "https://api.pokemontcg.io/v2";
const TCGDEX_API_BASE = "https://api.tcgdex.net/v2";
const MIN_YEAR = 1998;
const MAX_YEAR = 2026;
const SET_CONCURRENCY = 4;
const FETCH_ATTEMPTS = 5;
const FETCH_TIMEOUT_MS = 20_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeForSearch(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildSlug(languageCode, id) {
  return `${languageCode}--${id}`;
}

/** The Pokemon TCG API leaves a few rarities as raw enums, e.g. MEGA_ATTACK_RARE. */
function rarityLabel(rarity) {
  return /^[A-Z]+(_[A-Z]+)+$/.test(rarity ?? "")
    ? rarity.toLowerCase().replace(/(^|_)([a-z])/g, (_, gap, letter) => `${gap && " "}${letter.toUpperCase()}`)
    : (rarity ?? "");
}

function yearFromReleaseDate(value) {
  const match = String(value ?? "").match(/^(\d{4})/);
  return match ? Number.parseInt(match[1], 10) : null;
}

/**
 * The Pokemon TCG API regularly answers a valid request with a 500/502 and
 * then serves it on the next try. Retry those; a 404 is a real answer.
 */
async function fetchJson(url) {
  let lastError;

  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; PokePokedex/1.0)",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (response.status === 404) {
        return null;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${url}`);
      }

      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < FETCH_ATTEMPTS) {
        await sleep(500 * 2 ** (attempt - 1));
      }
    }
  }

  throw lastError;
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );

  return results;
}

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    DROP TABLE IF EXISTS cards_index;

    CREATE TABLE cards_index (
      slug TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      language_code TEXT NOT NULL,
      set_id TEXT NOT NULL,
      set_code TEXT NOT NULL,
      collector_number TEXT NOT NULL,
      printed_total INTEGER,
      name TEXT NOT NULL,
      english_name TEXT,
      localized_name TEXT,
      rarity TEXT,
      supertype TEXT,
      image_url TEXT,
      release_year INTEGER,
      search_text TEXT NOT NULL
    );

    CREATE INDEX idx_cards_index_search ON cards_index(search_text);
    CREATE INDEX idx_cards_index_collector
      ON cards_index(language_code, collector_number, printed_total);
    CREATE INDEX idx_cards_index_set ON cards_index(set_id, language_code);
  `);
}

async function fetchEnglishSetCards(setId) {
  const cards = [];
  let page = 1;
  let totalCount = Number.POSITIVE_INFINITY;

  while ((page - 1) * 250 < totalCount) {
    const payload = await fetchJson(
      `${POKEMON_TCG_API_BASE}/cards?q=set.id:${encodeURIComponent(setId)}&page=${page}&pageSize=250`,
    );

    if (!payload?.data?.length) {
      break;
    }

    totalCount = payload.totalCount ?? payload.data.length;
    cards.push(...payload.data);
    page += 1;

    if (payload.data.length < 250) {
      break;
    }
  }

  return cards;
}

async function fetchLocalizedSetCards(languageCode, setId) {
  const payload = await fetchJson(
    `${TCGDEX_API_BASE}/${languageCode}/sets/${encodeURIComponent(setId)}`,
  );

  return { cards: payload?.cards ?? [], releaseDate: payload?.releaseDate };
}

function removeDatabase(dbPath) {
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function indexedSetKeys() {
  if (!process.argv.includes("--missing") || !fs.existsSync(OUT_DB_PATH)) {
    return new Set();
  }

  const previous = new Database(OUT_DB_PATH, { readonly: true });
  const rows = previous.prepare("SELECT DISTINCT language_code, set_id FROM cards_index").all();
  previous.close();
  return new Set(rows.map((row) => `${row.language_code}/${row.set_id}`));
}

/** Copy rows from the previous index for sets that were skipped or failed upstream. */
function carryOverSets(db, sets) {
  if (!sets.length || !fs.existsSync(OUT_DB_PATH)) {
    return;
  }

  db.prepare("ATTACH DATABASE ? AS previous").run(OUT_DB_PATH);
  const copy = db.prepare(
    `INSERT OR IGNORE INTO cards_index
     SELECT * FROM previous.cards_index WHERE set_id = ? AND language_code = ?`,
  );
  for (const setRow of sets) {
    copy.run(setRow.set_id, setRow.language_code);
  }
  db.exec("DETACH DATABASE previous");
}

async function main() {
  if (!fs.existsSync(SETS_DB_PATH)) {
    console.error("Missing sets database. Run npm run db:seed:sets first.");
    process.exit(1);
  }

  const setsDb = new Database(SETS_DB_PATH, { readonly: true });
  const setRows = setsDb
    .prepare(
      `SELECT set_id, language_code, name, english_name, code, release_date, printed_total
       FROM tcg_sets
       WHERE language_code IN ('en', 'ja')
       ORDER BY release_date ASC`,
    )
    .all()
    .filter((row) => {
      const year = yearFromReleaseDate(row.release_date);
      return year == null || (year >= MIN_YEAR && year <= MAX_YEAR);
    })
    .filter((row) => !isPokemonTcgPocketSet(row));
  setsDb.close();

  fs.mkdirSync(path.dirname(OUT_DB_PATH), { recursive: true });
  // Build beside the live index and swap at the end, so an interrupted or
  // half-failed run never replaces a good index.
  const buildPath = `${OUT_DB_PATH}.building`;
  removeDatabase(buildPath);

  const db = new Database(buildPath);
  initSchema(db);

  const insert = db.prepare(`
    INSERT OR REPLACE INTO cards_index (
      slug, card_id, language_code, set_id, set_code, collector_number, printed_total,
      name, english_name, localized_name, rarity, supertype, image_url, release_year, search_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMany = db.transaction((rows) => {
    for (const row of rows) {
      insert.run(...row);
    }
  });

  const failedSets = [];
  const alreadyIndexed = indexedSetKeys();
  const isIndexed = (row) => alreadyIndexed.has(`${row.language_code}/${row.set_id}`);

  const seedSet = async (setRow) => {
    try {
      if (setRow.language_code === "en") {
        const cards = await fetchEnglishSetCards(setRow.set_id);
        const rows = cards.map((card) => [
          buildSlug("en", card.id),
          card.id,
          "en",
          setRow.set_id,
          setRow.code,
          card.number ?? "",
          card.set?.printedTotal ?? setRow.printed_total,
          card.name ?? "Unknown",
          card.name ?? "Unknown",
          card.name ?? "Unknown",
          rarityLabel(card.rarity),
          card.supertype ?? "Pokemon",
          card.images?.large ?? card.images?.small ?? "",
          yearFromReleaseDate(card.set?.releaseDate ?? setRow.release_date),
          normalizeForSearch(
            [card.name, setRow.name, setRow.code, card.number, rarityLabel(card.rarity)]
              .filter(Boolean)
              .join(" "),
          ),
        ]);
        insertMany(rows);
        console.log(`  EN ${setRow.code}: ${rows.length} cards`);
        return;
      }

      const { cards, releaseDate } = await fetchLocalizedSetCards("ja", setRow.set_id);
      const rows = cards.map((card) => [
        buildSlug("ja", card.id),
        card.id,
        "ja",
        setRow.set_id,
        setRow.code,
        card.localId ?? "",
        setRow.printed_total,
        card.name ?? "Unknown",
        card.name ?? "Unknown",
        card.name ?? "Unknown",
        card.rarity ?? "",
        "Pokemon",
        card.image ?? "",
        yearFromReleaseDate(releaseDate ?? setRow.release_date),
        normalizeForSearch(
          [card.name, setRow.name, setRow.english_name, setRow.code, card.localId]
            .filter(Boolean)
            .join(" "),
        ),
      ]);
      insertMany(rows);
      console.log(`  JA ${setRow.code}: ${rows.length} cards`);
    } catch (error) {
      failedSets.push(setRow);
      console.warn(`  FAILED ${setRow.language_code}/${setRow.code}:`, error.message);
    }
  };

  // English comes from the Pokemon TCG API and Japanese from TCGdex, so the
  // two languages can run side by side without extra load on either host.
  await Promise.all(
    ["en", "ja"].map((language) =>
      mapWithConcurrency(
        setRows.filter((row) => row.language_code === language && !isIndexed(row)),
        SET_CONCURRENCY,
        seedSet,
      ),
    ),
  );
  carryOverSets(db, [...failedSets, ...setRows.filter(isIndexed)]);

  const officialJapaneseCards = [
    {
      cardId: "37382",
      slug: "ja--official-37382",
      setCode: "SM12",
      collectorNumber: "100",
      printedTotal: 95,
      localizedName: "アルセウス&ディアルガ&パルキアGX",
      englishName: "Arceus & Dialga & Palkia GX",
      rarity: "Super Rare",
      imageUrl:
        "https://www.pokemon-card.com/assets/images/card_images/large/SM12/037382_P_ARUSEUSUDEIARUGAPARUKIAGX.jpg",
    },
    {
      cardId: "41654",
      slug: "ja--official-41654",
      setCode: "S10P",
      collectorNumber: "071",
      printedTotal: 67,
      localizedName: "オリジンパルキアV",
      englishName: "Origin Forme Palkia V",
      rarity: "Super Rare",
      imageUrl:
        "https://www.pokemon-card.com/assets/images/card_images/large/S10P/041654_P_ORIJINPARUKIAV.jpg",
    },
  ];

  for (const card of officialJapaneseCards) {
    insert.run(
      card.slug,
      `official-${card.cardId}`,
      "ja",
      card.setCode,
      card.setCode,
      card.collectorNumber,
      card.printedTotal,
      `${card.localizedName} (${card.englishName})`,
      card.englishName,
      card.localizedName,
      card.rarity,
      "Pokemon",
      card.imageUrl,
      null,
      normalizeForSearch(
        [
          card.localizedName,
          card.englishName,
          card.setCode,
          card.collectorNumber,
          `${card.collectorNumber}/${card.printedTotal}`,
        ].join(" "),
      ),
    );
  }

  const unique = db.prepare("SELECT COUNT(*) AS c FROM cards_index").get().c;
  db.close();
  removeDatabase(OUT_DB_PATH);
  fs.renameSync(buildPath, OUT_DB_PATH);

  const sizeMb = (fs.statSync(OUT_DB_PATH).size / (1024 * 1024)).toFixed(1);
  console.log(`Done. ${unique} cards indexed (${sizeMb} MB) -> ${OUT_DB_PATH}`);

  if (failedSets.length) {
    const labels = failedSets.map((row) => `${row.language_code}/${row.set_id}`).join(", ");
    console.error(`${failedSets.length} set(s) failed upstream and may be missing: ${labels}`);
    console.error("Fill them in with: npm run db:seed:cards-index -- --missing");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
