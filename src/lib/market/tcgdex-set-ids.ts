import { buildTcgdexSetIdCandidate } from "@/lib/pokemon-tcg/text-and-collector-utils";

/** Sets whose TCGdex id cannot be derived from the Pokemon TCG API id. */
const TCGDEX_SET_IDS: Record<string, string> = {
  base6: "lc",
  bp: "bog",
  cel25c: "cel25cc",
  fut20: "fut2020",
  hsp: "hgssp",
  mcd11: "2011bw",
  mcd12: "2012bw",
  mcd14: "2014xy",
  mcd15: "2015xy",
  mcd16: "2016xy",
  mcd17: "2017sm",
  mcd18: "2018sm",
  mcd19: "2019sm",
  mcd21: "2021swsh",
  mcd22: "2022swsh",
  // Its Classic Collection (`me55c`) is left out: TCGdex numbers those 30 cards differently.
  me55: "30th",
  pgo: "swsh10.5",
  rsv10pt5: "sv10.5w",
  tk1a: "tk-ex-latia",
  tk1b: "tk-ex-latio",
  tk2a: "tk-ex-p",
  tk2b: "tk-ex-m",
  zsv10pt5: "sv10.5b",
};

export const irregularTcgdexSetId = (setId: string): string | undefined =>
  TCGDEX_SET_IDS[setId.trim().toLowerCase()];

/**
 * TCGdex pads some set ids (`sv08`), dots others (`swsh4.5sv`) and leaves the
 * rest alone (`base1`), so every guess is checked against its real set list.
 */
export function resolveTcgdexSetId(setId: string, knownIds: ReadonlySet<string>): string | null {
  const id = setId.trim().toLowerCase();
  const candidates = [
    irregularTcgdexSetId(id),
    id,
    buildTcgdexSetIdCandidate(id),
    id.replace(/pt5/, ".5"),
    id.replace(/^([a-z]+\d)5(?=[a-z]*$)/, "$1.5"),
  ];
  return candidates.find((candidate) => candidate && knownIds.has(candidate)) ?? null;
}

const CATALOG_SET_IDS = new Map(Object.entries(TCGDEX_SET_IDS).map(([id, tcgdexId]) => [tcgdexId, id]));

/** Japanese sets TCGdex has renamed. We hold both, and only the name of today is shown and priced. */
const FORMER_SET_IDS: Record<string, string> = { M2a: "M2A", SM10a: "sn10a", SM11: "sn11", SV1a: "sv1a" };
const RENAMED_SETS = new Map(Object.entries(FORMER_SET_IDS).flatMap((ids) => ids.map((id) => [id, ids] as const)));

export const isFormerSetId = (setId: string) => (RENAMED_SETS.get(setId)?.[0] ?? setId) !== setId;

/** The slug a Japanese card of a renamed set has under its other name. */
export function renamedSlug(slug: string): string | undefined {
  const [, setId, rest] = slug.match(/^ja--([A-Za-z0-9]+)(-.+)$/) ?? [];
  const other = RENAMED_SETS.get(setId)?.find((id) => id !== setId);
  return other && `ja--${other}${rest}`;
}

/** The ids an English set may be stored under when a link names it the way TCGdex does (`me06` for `me6`). */
export function catalogSetIdCandidates(setId: string): string[] {
  // TCGdex lists the Japanese "+" subsets twice. Pictures and prices are under the "+", whose `sm` can be small.
  if (/^sm\d[+p]$/i.test(setId)) {
    const number = setId[2];
    return [`SM${number}+`, `sm${number}+`, `SM${number}p`];
  }
  const renamed = RENAMED_SETS.get(setId);
  if (renamed) {
    return [...renamed];
  }
  const unpadded = setId.replace(/^([a-z]+)0(?=\d)/, "$1");
  const ids = [CATALOG_SET_IDS.get(setId), unpadded.replace(".5", "pt5"), unpadded.replace(".5", "5"), setId];
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/**
 * Lists that came from TCGdex link an English card as `sv08.5-001`. The catalog
 * calls it `sv8pt5-1`. These are the slugs it may be stored under, its own first.
 */
export function catalogSlugCandidates(slug: string): string[] {
  const at = slug.lastIndexOf("-");
  const japanese = slug.match(/^ja--(sm\d[+p])(-.+)$/i);
  if (japanese) {
    return [...new Set([slug, ...catalogSetIdCandidates(japanese[1]).map((set) => `ja--${set}${japanese[2]}`)])];
  }
  if (slug.includes("--") || at < 1) {
    const renamed = renamedSlug(slug);
    return renamed ? [slug, renamed] : [slug];
  }
  const setId = slug.slice(0, at);
  const number = slug.slice(at + 1);
  const sets = [...new Set([setId, ...catalogSetIdCandidates(setId)])];
  const numbers = [number, number.replace(/^([A-Za-z]*)0+(?=\d)/, "$1")];
  return [...new Set(sets.flatMap((set) => numbers.map((value) => `${set}-${value}`)))];
}
