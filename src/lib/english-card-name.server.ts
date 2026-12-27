import "server-only";

import { englishPart, isEnglish } from "@/lib/card-display-name";
import { resolveLocalizedSetEnglishName } from "@/lib/localized-set-market";
import { resolveJapanesePrintedNameToEnglishSync } from "@/lib/pokemon-name-db.server";
import type { TcgCard } from "@/types/pokemon";

/** The English name of a Japanese card. Catalog rows often repeat the Japanese one where it belongs. */
export function englishCardName(
  card: Pick<TcgCard, "name"> & Partial<Pick<TcgCard, "englishName" | "localizedName">>,
): string | undefined {
  const printed = (card.localizedName ?? card.name).replace(/\s*\([^)]*\)\s*$/, "").trim();
  const name =
    englishPart(card.englishName) ??
    englishPart(card.name) ??
    resolveJapanesePrintedNameToEnglishSync(printed);
  return name && isEnglish(name) ? name : undefined;
}

export function englishSetName(
  set: Pick<TcgCard, "setId" | "setCode"> & Partial<Pick<TcgCard, "setName" | "setEnglishName">>,
): string | undefined {
  // Some sources put the set's code where its name belongs.
  const named = [set.setEnglishName, set.setName]
    .map(englishPart)
    .find((name) => name && ![set.setCode, set.setId].some((code) => code?.toLowerCase() === name.toLowerCase()));
  return (
    resolveLocalizedSetEnglishName(set.setCode || set.setId) ??
    resolveLocalizedSetEnglishName(set.setId) ??
    named
  );
}

/** Fills in the English card and set name of a Japanese print. */
export function withEnglishName(card: TcgCard): TcgCard {
  if (card.language !== "ja") {
    return card;
  }
  const englishName = englishCardName(card);
  const setEnglishName = englishSetName(card);
  return {
    ...card,
    ...(englishName ? { englishName } : {}),
    ...(setEnglishName ? { setEnglishName } : {}),
  };
}
