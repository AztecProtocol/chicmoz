import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  HexString,
  chicmozL2PendingTxSchema,
  type ChicmozL2PendingTx,
} from "@chicmoz-pkg/types";
import { and, desc, eq, getTableColumns, gt } from "drizzle-orm";
import { z } from "zod";
import { l2Tx } from "../../../database/schema/l2tx/index.js";
import { getPublicCallRequestsByTxHash } from "../l2Public-call/get.js";
import { getL2ToL1MsgsByTxHash } from "../l2PendingL2ToL1Msg/get.js";

export const getTxs = async (): Promise<ChicmozL2PendingTx[]> => {
  const res = await db()
    .select({
      ...getTableColumns(l2Tx),
    })
    .from(l2Tx)
    .orderBy(desc(l2Tx.birthTimestamp));

  if (!res) {
    return [];
  }

  return z.array(chicmozL2PendingTxSchema).parse(res);
};

export const getTxByHash = async (
  hash: HexString,
): Promise<ChicmozL2PendingTx | null> => {
  const res = await db()
    .select({ ...getTableColumns(l2Tx) })
    .from(l2Tx)
    .where(eq(l2Tx.txHash, hash))
    .limit(1);

  if (!res || res.length === 0) {
    return null;
  }

  const tx = res[0];
  const [publicCallRequests, l2ToL1Msgs] = await Promise.all([
    getPublicCallRequestsByTxHash(hash),
    getL2ToL1MsgsByTxHash(hash),
  ]);

  return chicmozL2PendingTxSchema.parse({
    ...tx,
    publicCallRequests:
      publicCallRequests.length > 0 ? publicCallRequests : undefined,
    l2ToL1Msgs: l2ToL1Msgs.length > 0 ? l2ToL1Msgs : undefined,
  });
};

/** Whether the listener saw the tx enter its mempool again after `birth`. */
export const isPendingSince = async (
  { txHash, birth }: { txHash: HexString; birth: number },
  executor: ReturnType<typeof db> = db(),
): Promise<boolean> => {
  const res = await executor
    .select({ txHash: l2Tx.txHash })
    .from(l2Tx)
    .where(and(eq(l2Tx.txHash, txHash), gt(l2Tx.birthTimestamp, birth)));
  return res.length > 0;
};
