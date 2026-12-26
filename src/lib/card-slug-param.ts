/**
 * The card id from a page address. Next.js hands it over as typed, so a "+" that an
 * app wrote as "%2B" when sharing the link would otherwise match no card.
 */
export function cardSlugFromParam(param: string) {
  try {
    return decodeURIComponent(param);
  } catch {
    return param;
  }
}
