import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1L2BlockProposed,
  type ChicmozL1L2ProofVerified,
} from "@chicmoz-pkg/types";
import { type SQL, sql } from "drizzle-orm";
import { type PgColumn } from "drizzle-orm/pg-core";
import {
  l1L2BlockProposedTable,
  l1L2ProofVerifiedTable,
} from "../../schema/index.js";

const excluded = (column: PgColumn): SQL =>
  sql`excluded.${sql.identifier(column.name)}`;

/**
 * When a delivered frame replaces the stored row of its key, so that the row
 * does not depend on the order of delivery or replay. A finalized frame
 * replaces a row that is not, and a frame that is not never replaces a
 * finalized row; a stored NULL counts as not finalized. Within one tier the
 * frame from the higher or equal L1 block wins, except that with
 * `finalizedWins: "earliest"` the lower or equal one wins among finalized
 * frames.
 */
const replacesStoredRow = (
  {
    isFinalized,
    l1BlockNumber,
  }: { isFinalized: PgColumn; l1BlockNumber: PgColumn },
  finalizedWins: "latest" | "earliest",
): SQL => {
  const incomingFinal = sql`${excluded(isFinalized)} IS TRUE`;
  const storedFinal = sql`${isFinalized} IS TRUE`;
  const storedLive = sql`${isFinalized} IS NOT TRUE`;
  const later = sql`${excluded(l1BlockNumber)} >= ${l1BlockNumber}`;
  if (finalizedWins === "latest") {
    return sql`(${incomingFinal} AND ${storedLive}) OR ((${incomingFinal}) = (${storedFinal}) AND ${later})`;
  }
  const incomingLive = sql`${excluded(isFinalized)} IS NOT TRUE`;
  const earlier = sql`${excluded(l1BlockNumber)} <= ${l1BlockNumber}`;
  return sql`(${incomingFinal} AND ${storedLive}) OR (${incomingLive} AND ${storedLive} AND ${later}) OR (${incomingFinal} AND ${storedFinal} AND ${earlier})`;
};

/** The columns a replacing frame writes; the key columns stay. */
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
