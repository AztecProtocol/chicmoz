import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1L2BlockProposed,
  type ChicmozL1L2ProofVerified,
} from "@chicmoz-pkg/types";
import {
  l1L2BlockProposedTable,
  l1L2ProofVerifiedTable,
} from "../../schema/index.js";
import { replacesStoredRow } from "../l1/once-per-log.js";

const frameColumns = (
  frame: ChicmozL1L2BlockProposed | ChicmozL1L2ProofVerified,
) => {
  if (!frame.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }
  return {
    l1ContractAddress: frame.l1ContractAddress,
    l1BlockNumber: frame.l1BlockNumber,
    l1BlockHash: frame.l1BlockHash,
    l1TransactionHash: frame.l1TransactionHash ?? null,
    l1BlockTimestamp: frame.l1BlockTimestamp,
    isFinalized: frame.isFinalized,
  };
};

export const addL1L2BlockProposed = async (
  proposedData: ChicmozL1L2BlockProposed,
): Promise<void> => {
  const frame = frameColumns(proposedData);
  await db()
    .insert(l1L2BlockProposedTable)
    .values({
      ...frame,
      l2BlockNumber: proposedData.checkpointNumber,
      archive: proposedData.archive,
    })
    .onConflictDoUpdate({
      target: [
        l1L2BlockProposedTable.l2BlockNumber,
        l1L2BlockProposedTable.archive,
      ],
      set: frame,
      setWhere: replacesStoredRow(l1L2BlockProposedTable, "latest"),
    });
};

/**
 * Among finalized frames the earliest is kept: a prover may submit the same
 * proof again after its epoch closed, and only an end's first accepted
 * submission can have moved the proven tip.
 */
export const addL1L2ProofVerified = async (
  proofVerifiedData: ChicmozL1L2ProofVerified,
): Promise<void> => {
  const frame = frameColumns(proofVerifiedData);
  await db()
    .insert(l1L2ProofVerifiedTable)
    .values({
      ...frame,
      l2BlockNumber: proofVerifiedData.checkpointNumber,
      proverId: proofVerifiedData.proverId,
    })
    .onConflictDoUpdate({
      target: [
        l1L2ProofVerifiedTable.l2BlockNumber,
        l1L2ProofVerifiedTable.proverId,
      ],
      set: frame,
      setWhere: replacesStoredRow(l1L2ProofVerifiedTable, "earliest"),
    });
};
