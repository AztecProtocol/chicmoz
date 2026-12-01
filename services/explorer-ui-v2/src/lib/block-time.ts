type TimedBlock = { timestamp: number; orphan?: boolean };

/** Each timestamp of the canonical `blocks`, with how many blocks carry it. */
const blocksPerTimestamp = (blocks: readonly TimedBlock[]) => {
  const counts = new Map<number, number>();
  for (const { timestamp, orphan } of blocks) {
    if (!orphan) {
      counts.set(timestamp, (counts.get(timestamp) ?? 0) + 1);
    }
  }
  return counts;
};

/**
 * Mean milliseconds per block over the canonical `blocks`: the time from
 * their earliest timestamp to their latest over the blocks after the
 * earliest. The blocks of a checkpoint share its timestamp, so the earliest
 * checkpoint's blocks open the span rather than fill it. Undefined below
 * two distinct timestamps.
 */
export const msPerBlock = (
  blocks: readonly TimedBlock[],
): number | undefined => {
  const times = blocks
    .filter((block) => !block.orphan)
    .map((block) => block.timestamp);
  const first = Math.min(...times);
  const after = times.filter((time) => time > first).length;
  return after > 0 ? (Math.max(...times) - first) / after : undefined;
};

/** The most common of `gaps`, the smaller on a tie. */
const commonestGap = (gaps: readonly number[]): number => {
  const counts = new Map<number, number>();
  for (const gap of gaps) {
    counts.set(gap, (counts.get(gap) ?? 0) + 1);
  }
  return [...counts].reduce((best, gap) =>
    gap[1] > best[1] || (gap[1] === best[1] && gap[0] < best[0]) ? gap : best,
  )[0];
};

export type BlockRhythm = {
  /**
   * The most common gap between consecutive distinct timestamps, as a block
   * carries its slot's start: skipped slots and a stray close pair do not
   * move it.
   */
  slotMs: number;
  /** Canonical blocks per distinct timestamp, rounded. */
  blocksPerSlot: number;
  /** Whether every timestamp carries the same number of blocks. */
  exact: boolean;
};

/**
 * How the chain has been producing: undefined below two distinct timestamps
 * or with a gap between them that is not a finite positive number.
 */
export const blockRhythm = (
  blocks: readonly TimedBlock[],
): BlockRhythm | undefined => {
  const counts = blocksPerTimestamp(blocks);
  const times = [...counts.keys()].sort((a, b) => a - b);
  const gaps = times.slice(1).map((time, i) => time - times[i]);
  if (
    gaps.length === 0 ||
    !gaps.every((gap) => Number.isFinite(gap) && gap > 0)
  ) {
    return undefined;
  }
  const perTimestamp = [...counts.values()];
  const total = perTimestamp.reduce((sum, count) => sum + count, 0);
  return {
    slotMs: commonestGap(gaps),
    blocksPerSlot: Math.max(1, Math.round(total / times.length)),
    exact: perTimestamp.every((count) => count === perTimestamp[0]),
  };
};

/** Milliseconds as seconds, to a tenth when not whole. */
export const secondsText = (ms: number): string =>
  String(Math.round(ms / 100) / 10);

/** For example "about 3 blocks per 72 s slot". */
export const describeRhythm = ({
  slotMs,
  blocksPerSlot,
  exact,
}: BlockRhythm): string =>
  `${exact ? "" : "about "}${blocksPerSlot} block${
    blocksPerSlot === 1 ? "" : "s"
  } per ${secondsText(slotMs)} s slot`;
