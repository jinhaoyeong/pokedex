import type { PokemonTcgCardApiResponse } from "@/lib/pokemon-tcg/api-types";

/**
 * Every English set and card with its facts, from the files the Pokemon TCG API
 * itself is built on. The API goes offline on 1 March 2027 and often answers with
 * an error before that; its project says the files stay. They use the same ids.
 * Sets released after they stop being updated come from TCGplayer's daily list.
 */
const HOSTS = [
  "https://cdn.jsdelivr.net/gh/PokemonTCG/pokemon-tcg-data@master",
  "https://raw.githubusercontent.com/PokemonTCG/pokemon-tcg-data/master",
];
const REVALIDATE_SECONDS = 86_400;
const KEEP_MS = 6 * 3_600_000;
/** A set is about 200 KB, and a server is mostly asked for the same few. */
const KEPT_FILES = 24;

type EnglishCard = PokemonTcgCardApiResponse["data"][number];
export type EnglishSet = {
  id: string;
  name: string;
  series: string;
  printedTotal: number;
  total: number;
  releaseDate: string;
};

const kept = new Map<string, { at: number; file: Promise<unknown> }>();

async function download(path: string, timeoutMs: number) {
  let problem: unknown;
  for (const host of HOSTS) {
    try {
      const response = await fetch(`${host}/${path}`, {
        next: { revalidate: REVALIDATE_SECONDS },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        return (await response.json()) as unknown;
      }
      problem = new Error(`HTTP ${response.status} for ${path}`);
    } catch (error) {
      problem = error;
    }
  }
  throw problem;
}

function readFile<T>(path: string, timeoutMs: number): Promise<T> {
  const known = kept.get(path);
  if (known && Date.now() - known.at < KEEP_MS) {
    return known.file as Promise<T>;
  }
  const file = download(path, timeoutMs);
  kept.delete(path);
  kept.set(path, { at: Date.now(), file });
  file.catch(() => kept.delete(path));
  if (kept.size > KEPT_FILES) {
    kept.delete(kept.keys().next().value!);
  }
  return file as Promise<T>;
}

export async function readEnglishSets(timeoutMs = 8_000): Promise<EnglishSet[]> {
  const sets = await readFile<EnglishSet[]>("sets/en.json", timeoutMs);
  if (!Array.isArray(sets) || !sets.length) {
    throw new Error("The list of English sets is empty");
  }
  return sets;
}

/** The files name a card's set only by where they are, so it is added to each card. */
export async function readEnglishSetCards(set: EnglishSet, timeoutMs = 8_000): Promise<EnglishCard[]> {
  const cards = await readFile<EnglishCard[]>(`cards/en/${encodeURIComponent(set.id)}.json`, timeoutMs);
  return cards.map((card) => ({ ...card, set }));
}

/** The first of these ids that is an English card. Null when none is, or the files cannot be read. */
export async function findEnglishCard(ids: string[], timeoutMs = 2_000): Promise<EnglishCard | null> {
  try {
    const sets = new Map((await readEnglishSets(timeoutMs)).map((set) => [set.id, set]));
    for (const id of ids) {
      const set = sets.get(id.slice(0, id.lastIndexOf("-")));
      const card = set && (await readEnglishSetCards(set, timeoutMs)).find((entry) => entry.id === id);
      if (card) {
        return card;
      }
    }
  } catch {
    // The live catalogs are asked instead.
  }
  return null;
}
