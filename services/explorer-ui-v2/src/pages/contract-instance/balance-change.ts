import {
  CONTRACT_INSTANCE_BALANCE_HISTORY_LIMIT,
  type ChicmozContractInstanceBalance,
} from "@chicmoz-pkg/types";
import { ageStr, fmtNum, formatFees } from "~/lib/utils";

const DAY_MS = 24 * 60 * 60 * 1000;
// Under a minute, or ahead of the clock, a span would read "since just now".
const MIN_SPAN_MS = 60 * 1000;

type Snapshot = Pick<ChicmozContractInstanceBalance, "balance" | "timestamp">;

export type BalanceChange = {
  delta: bigint;
  /** Start of the measured span. */
  since: number;
  /** False when the history starts inside the last day. */
  fullDay: boolean;
};

/**
 * Change of the recorded balance over the 24 hours before `now`, up to
 * `current`, from a history ordered oldest first. The balance a day ago is
 * the last snapshot taken at or before then; a history that starts later is
 * measured from its first snapshot. Undefined when the history does not end
 * at `current`, or starts less than a minute before `now`.
 */
export const balanceChangeOverDay = (
  history: readonly Snapshot[],
  current: Snapshot,
  now: number,
): BalanceChange | undefined => {
  if (history.length === 0) {
    return undefined;
  }
  const latest = history[history.length - 1];
  if (
    latest.timestamp !== current.timestamp ||
    latest.balance !== current.balance
  ) {
    return undefined;
  }
  const dayAgo = now - DAY_MS;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].timestamp <= dayAgo) {
      return {
        delta: current.balance - history[i].balance,
        since: dayAgo,
        fullDay: true,
      };
    }
  }
  const first = history[0];
  if (now - first.timestamp < MIN_SPAN_MS) {
    return undefined;
  }
  return {
    delta: current.balance - first.balance,
    since: first.timestamp,
    fullDay: false,
  };
};

/** "42 snapshots", or "latest 1,000 snapshots" when the answer is capped. */
export const describeSnapshotCount = (count: number): string =>
  count >= CONTRACT_INSTANCE_BALANCE_HISTORY_LIMIT
    ? `latest ${fmtNum(CONTRACT_INSTANCE_BALANCE_HISTORY_LIMIT)} snapshots`
    : `${count} snapshot${count === 1 ? "" : "s"}`;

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
