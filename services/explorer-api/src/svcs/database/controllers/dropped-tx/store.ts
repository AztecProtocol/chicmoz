import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { ChicmozL2DroppedTx } from "@chicmoz-pkg/types";
import { eq, lt, or } from "drizzle-orm";
import { logger } from "../../../../logger.js";
import { droppedTx, ORPHANED } from "../../schema/dropped-tx/index.js";

/**
 * Stores the listener's drop of a tx. It replaces the row of an earlier drop,
 * and any row a reorg wrote.
 */
export const storeDroppedTx = async (
  tx: ChicmozL2DroppedTx,
  executor: ReturnType<typeof db> = db(),
): Promise<void> => {
  const res = await executor
    .insert(droppedTx)
    .values(tx)
    .onConflictDoUpdate({
      target: droppedTx.txHash,
      set: {
        createdAsPendingAt: tx.createdAsPendingAt,
        droppedAt: tx.droppedAt,
        dropReason: tx.dropReason ?? null,
      },
      setWhere: or(
        eq(droppedTx.dropReason, ORPHANED),
        lt(droppedTx.createdAsPendingAt, tx.createdAsPendingAt),
      ),
    })
    .returning();
  if (res.length > 0) {
    logger.info(`🗑️ Stored dropped tx: ${tx.txHash}`);
  }
};
