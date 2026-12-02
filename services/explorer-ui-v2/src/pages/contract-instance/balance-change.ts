import { type ChicmozContractInstanceBalance } from "@chicmoz-pkg/types";
import { ageStr, formatFees } from "~/lib/utils";

const DAY_MS = 24 * 60 * 60 * 1000;

type Snapshot = Pick<ChicmozContractInstanceBalance, "balance" | "timestamp">;

export type BalanceChange = {
  delta: bigint;
  /** Start of the measured span. */
  since: number;
  /** False when the history starts inside the last day. */
  fullDay: boolean;
};

/**
 * Change of the recorded balance over the 24 hours before `now`, from a
 * history ordered oldest first. The balance a day ago is the last snapshot
 * taken at or before then; a history that starts later is measured from its
 * first snapshot.
 */
export const balanceChangeOverDay = (
  history: readonly Snapshot[],
  now: number,
): BalanceChange | undefined => {
  if (history.length === 0) {
    return undefined;
  }
  const latest = history[history.length - 1];
  const dayAgo = now - DAY_MS;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].timestamp <= dayAgo) {
      return {
        delta: latest.balance - history[i].balance,
        since: dayAgo,
        fullDay: true,
      };
    }
  }
  return {
    delta: latest.balance - history[0].balance,
    since: history[0].timestamp,
    fullDay: false,
  };
};

/** "▼ 1.234 · 24h", or "no change · since 3h 5m ago" for a shorter history. */
export const describeBalanceChange = (
  { delta, since, fullDay }: BalanceChange,
  decimals: number,
): string => {
  const amount =
    delta === 0n
      ? "no change"
      : `${delta > 0n ? "▲" : "▼"} ${formatFees(delta < 0n ? -delta : delta, decimals)}`;
  return `${amount} · ${fullDay ? "24h" : `since ${ageStr(since)}`}`;
};
