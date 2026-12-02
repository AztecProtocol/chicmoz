import { durationStr, fmtNum } from "./utils";

/** When an epoch closes, as the API gives it beside the epoch. */
export type EpochClose = { endTimestamp: number; slotDuration: number };

/** Where an L1 time lies against an epoch's close. */
export type ProofLag = {
  /** Signed: negative before the close. */
  ms: number;
  /** The distance in whole seconds, as "2m 12s". */
  duration: string;
  /** Whole slots in the distance, truncated toward zero. */
  slots: number;
};

/** Null without a time. */
export const proofLag = (
  timestamp: number | null | undefined,
  { endTimestamp, slotDuration }: EpochClose,
): ProofLag | null => {
  if (timestamp === null || timestamp === undefined) {
    return null;
  }
  const ms = timestamp - endTimestamp;
  const seconds = Math.trunc(Math.abs(ms) / 1000);
  return {
    ms,
    duration: durationStr(seconds),
    slots: Math.trunc(seconds / slotDuration),
  };
};

/** "2m 12s after close · 1 slot", "5s before close · 0 slots"; "—" without a time. */
export const proofLagText = (
  timestamp: number | null | undefined,
  close: EpochClose,
): string => {
  const lag = proofLag(timestamp, close);
  if (!lag) {
    return "—";
  }
  const side = lag.ms < 0 ? "before" : "after";
  // A narrow cell wraps before the count, not between it and its unit.
  const slots = `${fmtNum(lag.slots)}\u00a0${lag.slots === 1 ? "slot" : "slots"}`;
  return `${lag.duration} ${side} close · ${slots}`;
};

/** "+2m 12s", "−40s" (U+2212); "—" without a time. */
export const proofLagShort = (
  timestamp: number | null | undefined,
  close: EpochClose,
): string => {
  const lag = proofLag(timestamp, close);
  return lag ? `${lag.ms < 0 ? "−" : "+"}${lag.duration}` : "—";
};

/** The close the API gives with `epoch`, or null while it gives none. */
export const epochCloseOf = (epoch: {
  endTimestamp?: number;
  slotDuration?: number;
}): EpochClose | null =>
  epoch.endTimestamp === undefined || epoch.slotDuration === undefined
    ? null
    : { endTimestamp: epoch.endTimestamp, slotDuration: epoch.slotDuration };
