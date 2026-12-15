import { z } from "zod";

/**
 * A validator frame dated further ahead of this clock is refused: the state it
 * carries would carry its time, and outrank every frame dated before it.
 */
export const MAX_FRAME_LEAD_MS = 60 * 60 * 1000;

// Milliseconds a Date can hold: the routes make one of each.
export const timeSchema = z.number().int().min(0).max(8.64e15);

/** Below 10^77, a numeric(77, 0) column. */
export const uint256StringSchema = z.string().regex(/^\d{1,77}$/);

const MAX_BIGINT = 2n ** 63n - 1n;

/** An L1 block number a Postgres bigint holds, in decimal. */
export const l1HeightSchema = z
  .string()
  .regex(/^\d{1,19}$/)
  .refine((height) => BigInt(height) <= MAX_BIGINT, "beyond a bigint")
  .transform((height) => BigInt(height));
