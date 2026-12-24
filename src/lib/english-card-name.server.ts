import "server-only";

import { englishPart, isEnglish } from "@/lib/card-display-name";
import { resolveLocalizedSetEnglishName } from "@/lib/localized-set-market";
import { resolveJapanesePrintedNameToEnglishSync } from "@/lib/pokemon-name-db.server";
import type { TcgCard } from "@/types/pokemon";

/**
 * Fills in the English card and set name of a Japanese print. Catalog rows often
 * repeat the Japanese name where the English one belongs.
 */
export function withEnglishName(card: TcgCard): TcgCard {
  if (card.language !== "ja") {
    return card;
  }
  const printed = (card.localizedName ?? card.name).replace(/\s*\([^)]*\)\s*$/, "").trim();
  const englishName =
    englishPart(card.englishName) ??
    englishPart(card.name) ??
    resolveJapanesePrintedNameToEnglishSync(printed);
  // Some sources put the set's code where its name belongs.
  const named = [card.setEnglishName, card.setName]
    .map(englishPart)
    .find((name) => name && ![card.setCode, card.setId].some((code) => code?.toLowerCase() === name.toLowerCase()));
  const setEnglishName =
    resolveLocalizedSetEnglishName(card.setCode || card.setId) ??
    resolveLocalizedSetEnglishName(card.setId) ??
    named;
  return {
    ...card,
    ...(englishName && isEnglish(englishName) ? { englishName } : {}),
    ...(setEnglishName ? { setEnglishName } : {}),
  };
}
