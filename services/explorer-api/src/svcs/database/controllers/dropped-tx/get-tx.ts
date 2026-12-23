import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  ChicmozL2DroppedTx,
  HexString,
  chicmozL2DroppedTxSchema,
} from "@chicmoz-pkg/types";
import { and, asc, eq, getTableColumns, gte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  droppedTx,
  ORPHANED,
} from "../../../database/schema/dropped-tx/index.js";

export const getDroppedTxs = async (): Promise<ChicmozL2DroppedTx[]> => {
  const res = await db()
    .select({
      ...getTableColumns(droppedTx),
    })
    .from(droppedTx)
    .orderBy(asc(droppedTx.droppedAt));

  if (!res) {
    return [];
  }

  return z.array(chicmozL2DroppedTxSchema).parse(res);
};

export const getDroppedTxByHash = async (
  hash: HexString,
): Promise<ChicmozL2DroppedTx | null> => {
  const res = await db()
    .select({ ...getTableColumns(droppedTx) })
    .from(droppedTx)
    .where(eq(droppedTx.txHash, hash))
    .limit(1);

  if (!res || res.length === 0) {
    return null;
  }

  return chicmozL2DroppedTxSchema.parse(res[0]);
};

/**
 * Whether the listener dropped the tx it saw enter its mempool at `birth`, or
 * at a later time. A row a reorg wrote does not count: its times come from the
 * database's clock, not the listener's.
 */
export const isDroppedSince = async (
  { txHash, birth }: { txHash: HexString; birth: number },
  executor: ReturnType<typeof db> = db(),
): Promise<boolean> => {
  const res = await executor
    .select({ txHash: droppedTx.txHash })
    .from(droppedTx)
    .where(
      and(
        eq(droppedTx.txHash, txHash),
        gte(droppedTx.createdAsPendingAt, birth),
        sql`${droppedTx.dropReason} IS DISTINCT FROM ${ORPHANED}`,
      ),
    );
  return res.length > 0;
};
