/** Kept apart from the provider so client components can credit the source. */
export const POKEINVEST_SOURCE = "PokeInvest";
export const POKEINVEST_URL = "https://www.pokeinvest.io";

export function isPokeInvestSource(source?: string | null) {
  return Boolean(source?.includes(POKEINVEST_SOURCE));
}
