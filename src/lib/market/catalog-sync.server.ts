import "server-only";

import { and, eq, inArray, ne, notLike, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { cardsCatalog, pokemonSetsDict, tcgplayerGroups } from "@/db/schema";
import { resolveLocalizedSetEnglishName } from "@/lib/localized-set-market";
import { groupSetCode } from "@/lib/market/tcgplayer-catalog";
import { catalogSetIdCandidates } from "@/lib/market/tcgdex-set-ids";
import { catalogValuesFromCard } from "@/lib/pokemon-cards-cache.server";
import { normalizeCard } from "@/lib/pokemon-tcg-api";
import { readEnglishSetCards, readEnglishSets } from "@/lib/pokemon-tcg/english-card-files";
import { isPokemonTcgPocketSet } from "@/lib/pokemon-tcg/tcg-pocket";
import { normalizeSetCode } from "@/lib/pokemon-tcg/text-and-collector-utils";

/**
 * Keeps our own copy of every set complete. It used to be imported once,
 * so a set released later only had the few cards somebody had opened, and the
 * daily prices only cover cards we know. English sets come from the Pokemon TCG
 * API's own files, and from the API, which often fails, when those cannot be read.
 */
const API_URL = "https://api.pokemontcg.io/v2";
const TCGDEX_URL = "https://api.tcgdex.net/v2/ja";
const TCGDEX_CONCURRENCY = 4;
const PAGE_SIZE = 250;
const REQUEST_TIMEOUT_MS = 15_000;
const TRIES = 4;
const RETRY_PAUSE_MS = 1_500;
const WRITE_BATCH = 100;
/** Prices are left out: this API's stopped updating. */
const CARD_FIELDS = "id,name,number,rarity,supertype,subtypes,hp,types,artist,images,set";

type ApiCard = Parameters<typeof normalizeCard>[0];
type ApiSet = {
  id: string;
  name: string;
  series: string;
  printedTotal: number;
  total: number;
  releaseDate: string;
};
type ApiPage<T> = { data: T[]; totalCount: number };

async function ask<T>(path: string): Promise<ApiPage<T>> {
  let problem: unknown;
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    if (attempt) {
      await new Promise((done) => setTimeout(done, RETRY_PAUSE_MS));
    }
    try {
      const response = await fetch(`${API_URL}/${path}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        return (await response.json()) as ApiPage<T>;
      }
      problem = new Error(`The Pokemon TCG API returned HTTP ${response.status} for ${path}`);
      if (response.status < 500) {
        break;
      }
    } catch (error) {
      problem = error;
    }
  }
  throw problem;
}

async function readCards(set: ApiSet) {
  try {
    return (await readEnglishSetCards(set, REQUEST_TIMEOUT_MS)) as ApiCard[];
  } catch (error) {
    console.warn(`The card file of "${set.name}" could not be read`, error);
  }
  const setId = set.id;
  const cards: ApiCard[] = [];
  for (let page = 1; ; page += 1) {
    const { data, totalCount } = await ask<ApiCard>(
      `cards?q=set.id:${encodeURIComponent(setId)}&page=${page}&pageSize=${PAGE_SIZE}&orderBy=number&select=${CARD_FIELDS}`,
    );
    cards.push(...data);
    if (!data.length || cards.length >= totalCount) {
      return cards;
    }
  }
}

async function saveSets(sets: ApiSet[]) {
  const excluded = (column: string) => sql.raw(`excluded.${column}`);
  await getDb()
    .insert(pokemonSetsDict)
    .values(
      sets.map((set) => ({
        setId: set.id,
        languageCode: "en",
        name: set.name,
        englishName: set.name,
        code: normalizeSetCode(set.id),
        series: set.series,
        releaseDate: set.releaseDate,
        printedTotal: set.printedTotal ?? set.total,
        total: set.total,
        searchText: `${set.name} ${set.id} ${set.series}`.toLowerCase(),
      })),
    )
    .onConflictDoUpdate({
      target: [pokemonSetsDict.setId, pokemonSetsDict.languageCode],
      set: {
        name: excluded("name"),
        series: excluded("series"),
        releaseDate: excluded("release_date"),
        printedTotal: excluded("printed_total"),
        // A promo set's own count can be behind the cards already listed in it.
        total: sql`greatest(${excluded("total")}, ${pokemonSetsDict.total})`,
        updatedAt: new Date(),
      },
    });
}

/** Adds the cards we do not hold. Those we do keep what was learned about them. */
async function addMissing(set: ApiSet, held: Set<string>) {
  const cards = await readCards(set);
  const missing = cards
    .filter((card) => !held.has(card.id))
    .map((card) => ({
      ...catalogValuesFromCard(normalizeCard(card)),
      releaseYear: Number.parseInt(set.releaseDate, 10) || null,
    }));
  let added = 0;
  for (let start = 0; start < missing.length; start += WRITE_BATCH) {
    const saved = await getDb()
      .insert(cardsCatalog)
      .values(missing.slice(start, start + WRITE_BATCH))
      // A card opened through a TCGdex link was filed under TCGdex's name for the
      // set. Its slug starts with our own id, so this is where it belongs.
      .onConflictDoUpdate({
        target: cardsCatalog.slug,
        set: {
          cardId: sql`excluded.card_id`,
          setId: sql`excluded.set_id`,
          setCode: sql`excluded.set_code`,
        },
        setWhere: ne(cardsCatalog.setId, set.id),
      })
      .returning({ slug: cardsCatalog.slug });
    added += saved.length;
  }
  if (cards.length !== set.total) {
    // The set's own count can be off. What it lists is what a whole set means here.
    await getDb()
      .update(pokemonSetsDict)
      .set({ total: cards.length })
      .where(and(eq(pokemonSetsDict.setId, set.id), eq(pokemonSetsDict.languageCode, "en")));
  }
  return added;
}

/** Has the price sync work out again which product is which card. */
async function matchAgain(groupIds: number[]) {
  if (groupIds.length) {
    await getDb()
      .update(tcgplayerGroups)
      .set({ productsAt: null })
      .where(inArray(tcgplayerGroups.groupId, groupIds));
  }
}

export type CatalogSyncResult = {
  sets: number;
  filled: Array<{ set: string; added: number }>;
  failed: string[];
  /** Incomplete sets left for the next run because the time was up. */
  remaining: number;
};

export async function syncEnglishCatalog({ forMs }: { forMs: number }): Promise<CatalogSyncResult> {
  const startedAt = Date.now();
  const sets: ApiSet[] = await readEnglishSets(REQUEST_TIMEOUT_MS).catch(
    async () => (await ask<ApiSet>(`sets?pageSize=${PAGE_SIZE}`)).data,
  );
  await saveSets(sets);

  const rows = await getDb()
    .select({ setId: cardsCatalog.setId, cardId: cardsCatalog.cardId })
    .from(cardsCatalog)
    .where(eq(cardsCatalog.languageCode, "en"));
  const held = new Map<string, Set<string>>();
  for (const { setId, cardId } of rows) {
    held.set(setId, (held.get(setId) ?? new Set()).add(cardId));
  }

  const short = sets
    .filter((set) => (held.get(set.id)?.size ?? 0) < set.total)
    .sort((left, right) => right.releaseDate.localeCompare(left.releaseDate));
  const result: CatalogSyncResult = { sets: sets.length, filled: [], failed: [], remaining: 0 };
  for (const set of short) {
    if (Date.now() - startedAt > forMs) {
      result.remaining += 1;
      continue;
    }
    try {
      const added = await addMissing(set, held.get(set.id) ?? new Set());
      if (added) {
        result.filled.push({ set: set.id, added });
      }
    } catch (error) {
      console.error(`Completing the set "${set.name}" failed`, error);
      result.failed.push(set.id);
    }
  }

  if (result.filled.length) {
    // Groups that could not be placed before may be one of these sets.
    const filled = new Set(result.filled.map(({ set }) => set));
    const groups = await getDb()
      .select({ groupId: tcgplayerGroups.groupId, setId: tcgplayerGroups.setId })
      .from(tcgplayerGroups)
      .where(eq(tcgplayerGroups.categoryId, 3));
    const touched = groups
      .filter(({ setId }) => !setId || catalogSetIdCandidates(setId).some((id) => filled.has(id)))
      .map(({ groupId }) => groupId);
    await matchAgain(touched);
  }
  return result;
}

type JapaneseSetBrief = {
  id: string;
  name: string;
  cardCount: { total: number; official: number };
};
type JapaneseSet = JapaneseSetBrief & {
  releaseDate?: string;
  serie?: { name: string };
  cards: Array<{ id: string; localId: string; name: string; image?: string }>;
};

async function readTcgdex<T>(path: string): Promise<T> {
  const response = await fetch(`${TCGDEX_URL}/${path}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`TCGdex returned HTTP ${response.status} for ${path}`);
  }
  return (await response.json()) as T;
}

async function addJapaneseSet(set: JapaneseSet) {
  const code = normalizeSetCode(set.id);
  const englishName = resolveLocalizedSetEnglishName(set.id);
  const releaseDate = set.releaseDate ?? "";
  const facts = {
    name: set.name,
    releaseDate,
    printedTotal: set.cardCount.official,
    total: set.cardCount.total,
    ...(englishName ? { englishName } : {}),
  };
  await getDb()
    .insert(pokemonSetsDict)
    .values({
      setId: set.id,
      languageCode: "ja",
      code,
      series: set.serie?.name ?? "",
      searchText: `${set.name} ${englishName ?? ""} ${set.id}`.toLowerCase(),
      ...facts,
      englishName: englishName ?? set.name,
    })
    .onConflictDoUpdate({
      target: [pokemonSetsDict.setId, pokemonSetsDict.languageCode],
      set: { ...facts, updatedAt: new Date() },
    });

  let added = 0;
  for (let start = 0; start < set.cards.length; start += WRITE_BATCH) {
    const saved = await getDb()
      .insert(cardsCatalog)
      .values(
        set.cards.slice(start, start + WRITE_BATCH).map((card) => ({
          slug: `ja--${card.id}`,
          cardId: card.id,
          languageCode: "ja",
          setId: set.id,
          setCode: code,
          collectorNumber: card.localId,
          printedTotal: set.cardCount.official,
          name: card.name,
          englishName: card.name,
          localizedName: card.name,
          rarity: "",
          supertype: "Pokemon",
          imageUrl: card.image ?? "",
          releaseYear: Number.parseInt(releaseDate, 10) || null,
          searchText: `${card.name} ${set.name} ${englishName ?? ""} ${code} ${card.localId}`.toLowerCase(),
        })),
      )
      .onConflictDoNothing()
      .returning({ slug: cardsCatalog.slug });
    added += saved.length;
  }
  return added;
}

/**
 * The same for Japanese sets, from TCGdex. It knows some sets only by name. Those
 * are saved too, and the price sync fills them from TCGplayer's list of the set.
 */
export async function syncJapaneseCatalog({ forMs }: { forMs: number }): Promise<CatalogSyncResult> {
  const startedAt = Date.now();
  // The CS sets in this list are Simplified Chinese.
  const sets = (await readTcgdex<JapaneseSetBrief[]>("sets")).filter(
    (set) => !/^CS/.test(set.id) && !isPokemonTcgPocketSet({ id: set.id, code: set.id, name: set.name }),
  );
  const [rows, named] = await Promise.all([
    getDb()
      .selectDistinct({ setId: cardsCatalog.setId, cardId: cardsCatalog.cardId })
      .from(cardsCatalog)
      .where(and(eq(cardsCatalog.languageCode, "ja"), notLike(cardsCatalog.cardId, "official-%"))),
    getDb()
      .select({ setId: pokemonSetsDict.setId, name: pokemonSetsDict.name, total: pokemonSetsDict.total })
      .from(pokemonSetsDict)
      .where(eq(pokemonSetsDict.languageCode, "ja")),
  ]);
  const known = new Set(named.map(({ setId }) => setId));
  const held = new Map<string, number>();
  for (const { setId } of rows) {
    held.set(setId, (held.get(setId) ?? 0) + 1);
  }

  // TCGdex renames sets now and then ("sn11" became "SM11"), and saving both listed every card twice.
  const isRenamed = ({ id, name, cardCount: { total } }: JapaneseSetBrief) =>
    !held.get(id) &&
    named.some(
      (other) =>
        other.setId !== id &&
        (other.setId.toLowerCase() === id.toLowerCase() || (other.name === name && other.total === total)) &&
        (held.get(other.setId) ?? 0) >= total,
    );
  const short = sets.filter(
    (set) => (!known.has(set.id) || (held.get(set.id) ?? 0) < set.cardCount.total) && !isRenamed(set),
  );
  const result: CatalogSyncResult = { sets: sets.length, filled: [], failed: [], remaining: 0 };
  let next = 0;
  await Promise.all(
    Array.from({ length: TCGDEX_CONCURRENCY }, async () => {
      while (next < short.length) {
        const { id } = short[next++];
        if (Date.now() - startedAt > forMs) {
          result.remaining += 1;
          continue;
        }
        try {
          const added = await addJapaneseSet(await readTcgdex<JapaneseSet>(`sets/${encodeURIComponent(id)}`));
          if (added) {
            result.filled.push({ set: id, added });
          }
        } catch (error) {
          console.error(`Completing the Japanese set ${id} failed`, error);
          result.failed.push(id);
        }
      }
    }),
  );

  if (result.filled.length) {
    const filled = new Set(result.filled.map(({ set }) => set.toLowerCase()));
    const groups = await getDb()
      .select({ groupId: tcgplayerGroups.groupId, name: tcgplayerGroups.name, setId: tcgplayerGroups.setId })
      .from(tcgplayerGroups)
      .where(eq(tcgplayerGroups.categoryId, 85));
    await matchAgain(
      groups
        .filter(({ name, setId }) => filled.has((setId ?? groupSetCode(name) ?? "").toLowerCase()))
        .map(({ groupId }) => groupId),
    );
  }
  return result;
}
