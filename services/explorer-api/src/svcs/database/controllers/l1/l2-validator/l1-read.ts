import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { type EthAddress, type L1L2ValidatorStatus } from "@chicmoz-pkg/types";
import { sql } from "drizzle-orm";
import { l1L2ValidatorL1ReadTable as read } from "../../../schema/l1/l2-validator.js";

/** One attester's view on one rollup, read at a finalized L1 block. */
export type ValidatorL1Read = {
  rollupAddress: EthAddress;
  attester: EthAddress;
  observedAt: number;
  l1BlockNumber: bigint;
  status: L1L2ValidatorStatus;
  effectiveBalance: bigint;
  withdrawer: EthAddress;
  exit: {
    amount: bigint;
    exitableAt: number;
    recipientOrWithdrawer: EthAddress;
    isRecipient: boolean;
  } | null;
};

/**
 * Replaces the stored read of the attester on the rollup only when this one
 * is at a higher height, or at the same height and read later, so a read
 * delivered again or late changes nothing.
 */
export async function storeValidatorL1Read({
  rollupAddress,
  attester,
  observedAt,
  l1BlockNumber,
  status,
  effectiveBalance,
  withdrawer,
  exit,
}: ValidatorL1Read): Promise<void> {
  const values = {
    observedAt,
    l1BlockNumber,
    status,
    effectiveBalance: effectiveBalance.toString(),
    withdrawer: withdrawer.toLowerCase(),
    exitAmount: exit?.amount.toString() ?? null,
    exitExitableAt: exit?.exitableAt ?? null,
    exitRecipientOrWithdrawer:
      exit?.recipientOrWithdrawer.toLowerCase() ?? null,
    exitIsRecipient: exit?.isRecipient ?? null,
  };
  await db()
    .insert(read)
    .values({
      rollupAddress: rollupAddress.toLowerCase(),
      attesterAddress: attester.toLowerCase(),
      firstObservedAt: observedAt,
      ...values,
    })
    .onConflictDoUpdate({
      target: [read.rollupAddress, read.attesterAddress],
      set: values,
      setWhere: sql`excluded.l1_block_number > ${read.l1BlockNumber} OR (excluded.l1_block_number = ${read.l1BlockNumber} AND excluded.observed_at > ${read.observedAt})`,
    });
}
