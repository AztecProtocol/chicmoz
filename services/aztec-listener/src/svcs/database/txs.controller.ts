import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { ChicmozL2PendingTx, HexString } from "@chicmoz-pkg/types";
import { and, eq, inArray } from "drizzle-orm";
import { logger } from "../../logger.js";
import { txsTable, TxState, txStateValues } from "./schema.js";

type StoredTxMetadata = {
  additionalMsgSenders?: string;
};

const buildTxRow = (
  pendingTx: ChicmozL2PendingTx & StoredTxMetadata,
  txState: TxState,
) => {
  const excludedAddresses = new Set(
    [pendingTx.feePayer, pendingTx.initiator].filter(Boolean),
  );
  const additionalMsgSenders =
    pendingTx.publicCallRequests === undefined
      ? pendingTx.additionalMsgSenders
      : (() => {
          const additionalSenders = [
            ...new Set(
              pendingTx.publicCallRequests
                .map((r) => r.msgSender)
                .filter((addr) => !excludedAddresses.has(addr)),
            ),
          ];

          return additionalSenders.length > 0
            ? additionalSenders.join(",")
            : undefined;
        })();

  return {
    txHash: pendingTx.txHash,
    feePayer: pendingTx.feePayer,
    initiator: pendingTx.initiator ?? undefined,
    additionalMsgSenders,
    birthTimestamp: pendingTx.birthTimestamp,
    txState,
  };
};

const toStoredTx = (row: typeof txsTable.$inferSelect) => ({
  ...row,
  initiator: row.initiator ?? undefined,
  additionalMsgSenders: row.additionalMsgSenders ?? undefined,
});

export const storeOrUpdate = async (
  pendingTx: ChicmozL2PendingTx & StoredTxMetadata,
  txState: TxState,
) => {
  const row = buildTxRow(pendingTx, txState);
  await db().insert(txsTable).values(row).onConflictDoUpdate({
    target: txsTable.txHash,
    set: row,
  });
};

/** Stores a tx the mempool shows for the first time, or again after it was missing. */
export const storeUnannounced = async (pendingTx: ChicmozL2PendingTx) => {
  const row = buildTxRow(pendingTx, "unannounced");
  await db()
    .insert(txsTable)
    .values(row)
    .onConflictDoUpdate({
      target: txsTable.txHash,
      set: row,
      setWhere: inArray(txsTable.txState, ["suspected_dropped", "dropped"]),
    });
};

/**
 * Moves a tx to `txState` only from one of the states in `from`. A publish can
 * wait on the broker for seconds, and what another poller stored since the
 * read, such as a block that includes the tx, must stay.
 */
export const moveState = async (
  txHash: HexString,
  from: TxState[],
  txState: TxState,
) => {
  await db()
    .update(txsTable)
    .set({ txState })
    .where(and(eq(txsTable.txHash, txHash), inArray(txsTable.txState, from)));
};

export const getTxs = async (
  statesWhitelist: readonly TxState[] = txStateValues,
) => {
  const rows = await db()
    .select()
    .from(txsTable)
    .where(inArray(txsTable.txState, [...statesWhitelist]));

  return rows.map(toStoredTx);
};

/** The stored txs among `txHashes`, whatever their state. */
export const getTxsByHashes = async (txHashes: HexString[]) => {
  if (txHashes.length === 0) {
    return [];
  }
  const rows = await db()
    .select()
    .from(txsTable)
    .where(inArray(txsTable.txHash, txHashes));

  return rows.map(toStoredTx);
};

export const storeOrUpdateState = async (
  txHash: HexString,
  txState: TxState,
) => {
  await db()
    .update(txsTable)
    .set({ txState })
    .where(eq(txsTable.txHash, txHash));
};

export const deleteTx = async (txHash: HexString, txState?: TxState) => {
  let res;
  if (txState) {
    res = await db()
      .delete(txsTable)
      .where(and(eq(txsTable.txHash, txHash), eq(txsTable.txState, txState)))
      .returning();
  } else {
    res = await db()
      .delete(txsTable)
      .where(eq(txsTable.txHash, txHash))
      .returning();
  }
  logger.info(
    `🗑️ Deleted ${res.length} txs with hash ${txHash} and state ${txState}`,
  );
};
