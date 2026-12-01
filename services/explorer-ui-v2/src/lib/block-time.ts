import { BLOCK_TIME_TARGET_SECONDS } from "~/service/constants";

type TimedBlock = { timestamp: number; orphan?: boolean };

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

/**
 * Seconds per block for the next-block countdown: from the recent blocks,
 * else the all-time mean in ms the API gives, else the protocol target.
 */
export const blockTimeSeconds = (
  recentBlocks: readonly TimedBlock[] | undefined,
  allTimeMs: number | string | undefined,
): number => {
  const ms =
    msPerBlock(recentBlocks ?? []) ??
    (allTimeMs ? Number(allTimeMs) : undefined);
  return ms ? Math.max(1, Math.round(ms / 1000)) : BLOCK_TIME_TARGET_SECONDS;
};
