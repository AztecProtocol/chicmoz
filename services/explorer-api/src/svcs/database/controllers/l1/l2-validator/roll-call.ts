import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1L2ValidatorObservation,
  type EthAddress,
} from "@chicmoz-pkg/types";
import { eq, sql } from "drizzle-orm";
import { l1L2ValidatorRollCallTable as rollCall } from "../../../schema/l1/l2-validator.js";

/**
 * The newest roll call's own height: null when it carried none, though an
 * older roll call's height stays stored as a floor.
 */
export const newestRollCallHeight = sql<
  string | null
>`CASE WHEN ${rollCall.l1BlockObservedAt} >= ${rollCall.observedAt} THEN ${rollCall.l1BlockNumber} END`;

/** The newest roll call of the rollup (lowercase), if any was applied. */
export async function getRollCall(
  rollupAddress: string,
): Promise<ChicmozL1L2ValidatorObservation | undefined> {
  const [row] = await db()
    .select({
      observedAt: rollCall.observedAt,
      l1BlockNumber: newestRollCallHeight,
    })
    .from(rollCall)
    .where(eq(rollCall.rollupAddress, rollupAddress))
    .limit(1);
  return (
    row && {
      observedAt: row.observedAt,
      ...(row.l1BlockNumber === null
        ? {}
        : { l1BlockNumber: BigInt(row.l1BlockNumber) }),
    }
  );
}

/**
 * Marks an applied roll call of the rollup: its time when newer than the
 * stored one, and its height (with its time) when greater than the stored
 * one, or equal and read later. A roll call without a height never clears
 * one.
 */
export async function recordRollCall({
  rollupAddress,
  observedAt,
  l1BlockNumber,
}: {
  rollupAddress: EthAddress;
  observedAt: number;
  l1BlockNumber: bigint | null;
}): Promise<void> {
  // SET reads the stored row as it was, so both height columns see one test.
  const takesHeight = sql`excluded.l1_block_number IS NOT NULL AND (${rollCall.l1BlockNumber} IS NULL OR excluded.l1_block_number > ${rollCall.l1BlockNumber} OR (excluded.l1_block_number = ${rollCall.l1BlockNumber} AND excluded.l1_block_observed_at > ${rollCall.l1BlockObservedAt}))`;
  await db()
    .insert(rollCall)
    .values({
      rollupAddress: rollupAddress.toLowerCase(),
      observedAt,
      l1BlockNumber,
      l1BlockObservedAt: l1BlockNumber === null ? null : observedAt,
    })
    .onConflictDoUpdate({
      target: rollCall.rollupAddress,
      set: {
        observedAt: sql`GREATEST(${rollCall.observedAt}, excluded.observed_at)`,
        l1BlockNumber: sql`CASE WHEN ${takesHeight} THEN excluded.l1_block_number ELSE ${rollCall.l1BlockNumber} END`,
        l1BlockObservedAt: sql`CASE WHEN ${takesHeight} THEN excluded.l1_block_observed_at ELSE ${rollCall.l1BlockObservedAt} END`,
      },
    });
}
