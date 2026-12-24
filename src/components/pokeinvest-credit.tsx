import { POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";

/** PokeInvest allows showing its numbers only with this link on the same screen. */
export function PokeInvestCredit({ className }: { className?: string }) {
  return (
    <p className={className}>
      <a href={POKEINVEST_URL} target="_blank" rel="noreferrer" className="underline! underline-offset-2">
        Prices by PokeInvest
      </a>
    </p>
  );
}
