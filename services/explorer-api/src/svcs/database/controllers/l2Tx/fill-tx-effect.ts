import { type HexString } from "@chicmoz-pkg/types";
import { eq, sql } from "drizzle-orm";
import { txEffect } from "../../../database/schema/l2block/body.js";
import { type DbTx } from "../utils.js";

/**
 * Copies the fields a block does not carry from a pending tx onto its tx
 * effect, each only where the effect has none.
 */
export const fillTxEffect = async (
  dbTx: DbTx,
  tx: {
    txHash: HexString;
    feePayer: string;
    feePaymentMethod?: string | null;
    initiator?: string | null;
  },
): Promise<void> => {
  await dbTx
    .update(txEffect)
    .set({
      feePayer: sql`COALESCE(${txEffect.feePayer}, ${tx.feePayer})`,
      feePaymentMethod: sql`COALESCE(${txEffect.feePaymentMethod}, ${tx.feePaymentMethod ?? null})`,
      initiator: sql`COALESCE(${txEffect.initiator}, ${tx.initiator ?? null})`,
    })
    .where(eq(txEffect.txHash, tx.txHash));
};
