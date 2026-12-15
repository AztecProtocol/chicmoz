import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { type EthAddress } from "@chicmoz-pkg/types";
import { sql } from "drizzle-orm";
import { l1L2ValidatorRollCallTable as rollCall } from "../../../schema/l1/l2-validator.js";

/**
 * The newest roll call's own height: null when it carried none, though an
 * older roll call's height stays stored as a floor.
 */
export const newestRollCallHeight = sql<
  string | null
>`CASE WHEN ${rollCall.l1BlockObservedAt} >= ${rollCall.observedAt} THEN ${rollCall.l1BlockNumber} END`;

/**
 * Marks a roll call of the rollup once it is fully applied: a read is shown
 * over the roll call's state only when it is at least as new as this marker.
 * The marker keeps the highest height (on a tie, the later frame) with that
 * frame's time, and the time of the newest roll call that carried no height
 * when that is later. A roll call at a lower height changes nothing, so two
 * listeners at different heights leave the same marker in either order.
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
  const stored = {
    observedAt: rollCall.observedAt,
    height: rollCall.l1BlockNumber,
    heightAt: rollCall.l1BlockObservedAt,
  };
  // SET reads the stored row as it was, so every column sees the same test.
  const takesHeight = sql`excluded.l1_block_number IS NOT NULL AND (${stored.height} IS NULL OR excluded.l1_block_number > ${stored.height} OR (excluded.l1_block_number = ${stored.height} AND excluded.l1_block_observed_at > ${stored.heightAt}))`;
  const heightlessIsNewest = sql`(${stored.heightAt} IS NULL OR ${stored.observedAt} > ${stored.heightAt})`;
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
        observedAt: sql`CASE
          WHEN excluded.l1_block_number IS NULL OR (${takesHeight} AND ${heightlessIsNewest})
            THEN GREATEST(${stored.observedAt}, excluded.observed_at)
          WHEN ${takesHeight} THEN excluded.observed_at
          ELSE ${stored.observedAt} END`,
        l1BlockNumber: sql`CASE WHEN ${takesHeight} THEN excluded.l1_block_number ELSE ${stored.height} END`,
        l1BlockObservedAt: sql`CASE WHEN ${takesHeight} THEN excluded.l1_block_observed_at ELSE ${stored.heightAt} END`,
      },
    });
}
