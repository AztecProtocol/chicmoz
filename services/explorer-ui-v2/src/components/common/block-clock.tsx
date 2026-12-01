import { type FC, useState } from "react";
import { REFETCH_INTERVAL } from "~/hooks/api/utils";
import { useReactiveTime } from "~/hooks/use-reactive-time";
import {
  type BlockRhythm,
  describeRhythm,
  secondsText,
} from "~/lib/block-time";
import { cn } from "~/lib/utils";

type Props = {
  /** The block the count runs from: a new one restarts it, with a cue. */
  since: string | undefined;
  /** When this page first showed that block (ms). */
  seenAt: number;
  /** Whether that block arrived while the page was open, not with it. */
  arrived: boolean;
  /** When the latest-blocks list last answered (ms), 0 before it has. */
  observedAt: number;
  /** Without it the count shows no slot, no bar and no state. */
  rhythm: BlockRhythm | undefined;
};

// A normal gap between blocks reaches a slot plus a poll of the latest list.
const QUIET_AFTER_SLOTS = 1.5;
const STALLED_AFTER_SLOTS = 3;
// A hidden tab stops polling, and a request sent before a sleep can answer
// after it. The list runs one request at a time, so an answer that came
// within two polls of the one before it was asked for while the page polled.
const OBSERVED_WITHIN_MS = 2 * REFETCH_INTERVAL + 2_000;

/** The latest two values `at` took, latest first; 0 for one not yet taken. */
const useLastTwo = (at: number): readonly [number, number] => {
  const [pair, setPair] = useState<readonly [number, number]>([at, 0]);
  if (pair[0] === at) {
    return pair;
  }
  const next = [at, pair[0]] as const;
  setPair(next);
  return next;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** The count as a number and its unit: tenths of seconds, then m:ss, then h:mm. */
const countParts = (ms: number): [string, string] => {
  const tenths = Math.round(ms / 100);
  if (tenths < 1000) {
    return [(tenths / 10).toFixed(1), "s"];
  }
  const seconds = ms / 1000;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 100) {
    return [`${minutes}:${pad2(Math.floor(seconds % 60))}`, "min"];
  }
  return [`${Math.floor(minutes / 60)}:${pad2(minutes % 60)}`, "h"];
};

/**
 * Time since the latest block was first seen on this page, against the
 * chain's slot. Blocks come in bursts within a slot, so the state changes
 * only past gaps longer than a slot. The page cannot tell a halted chain
 * from its own lag, so the labels say what it has seen, and only while the
 * list answers. The block a page loads with may be older than its count,
 * so its first cycle shows only the stalled state.
 */
export const BlockClock: FC<Props> = ({
  since,
  seenAt,
  arrived,
  observedAt,
  rhythm,
}) => {
  const now = useReactiveTime(100);
  const [answered, answeredBefore] = useLastTwo(observedAt);
  const elapsed = Math.max(0, now - seenAt);
  const observed =
    now - answered <= OBSERVED_WITHIN_MS &&
    answered - answeredBefore <= OBSERVED_WITHIN_MS;
  const slots = rhythm && observed ? elapsed / rhythm.slotMs : 0;
  const state =
    slots >= STALLED_AFTER_SLOTS
      ? "stalled"
      : slots >= QUIET_AFTER_SLOTS && arrived
        ? "quiet"
        : undefined;
  const [count, unit] = countParts(elapsed);

  return (
    <div className="block-clock">
      <div className="kicker clock-label">
        {arrived ? "Since last block" : "Waiting for the next block"}
      </div>
      <div className="clock-count">
        <span key={since} className={cn("clock-num", arrived && "fresh")}>
          {count}
          <span className="unit">{unit}</span>
        </span>
        <span className={cn("clock-state", state)} aria-live="polite">
          {state === "stalled"
            ? "no new block seen"
            : state === "quiet"
              ? "longer than usual"
              : ""}
        </span>
      </div>
      {rhythm ? (
        <>
          <div className="progress">
            <div
              className={cn("progress-fill", state)}
              style={{
                width: `${Math.min(100, (elapsed / rhythm.slotMs) * 100)}%`,
              }}
            />
          </div>
          <div className="progress-ticks">
            {[0, 1, 2, 3, 4].map((quarter) => (
              <span key={quarter}>
                {secondsText((rhythm.slotMs * quarter) / 4)}s
              </span>
            ))}
          </div>
          <div className="clock-rhythm">{describeRhythm(rhythm)}</div>
        </>
      ) : null}
    </div>
  );
};
