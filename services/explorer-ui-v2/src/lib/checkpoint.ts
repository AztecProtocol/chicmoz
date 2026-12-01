import { type BlockStatusKey } from "~/components/common";
import { fmtNum } from "~/lib/utils";

export const NOT_PROVEN_YET = "not proven yet";

/**
 * What to show in place of a proof transaction that is not listed, for a
 * block, checkpoint or epoch of `status`. Proofs are listed only once
 * Ethereum finalizes them, so the node can report one proven before its
 * proof is listed; a finalized one can still list none, when its proof is
 * not stored or not attributable while the rollup's epoch length is unknown.
 */
export const unlistedProofNote = (
  status: BlockStatusKey,
  subject: "block" | "checkpoint" | "epoch",
): string | undefined => {
  switch (status) {
    case "proposed":
    case "checkpointed":
      return NOT_PROVEN_YET;
    case "proven":
      return `the node reports this ${subject} proven; its proof transaction is listed once Ethereum finalizes it`;
    case "finalized":
      return `finalized, but no proof transaction is stored for this ${subject}`;
    default:
      return undefined;
  }
};

export const l1FinalityLabel = (isFinalized: boolean): string =>
  isFinalized ? "finalized on Ethereum" : "not yet finalized on Ethereum";

/**
 * "Checkpoint #33,600 · block 2 of 6". The index is 0-based on the wire; the
 * count is shown only when the caller knows the checkpoint lists the block.
 */
export const checkpointPositionLabel = (
  checkpointNumber: bigint,
  indexWithinCheckpoint: number | null | undefined,
  blockCount?: number,
): string => {
  const checkpoint = `Checkpoint #${fmtNum(checkpointNumber)}`;
  if (indexWithinCheckpoint === null || indexWithinCheckpoint === undefined) {
    return checkpoint;
  }
  const position = `block ${indexWithinCheckpoint + 1}`;
  return blockCount === undefined
    ? `${checkpoint} · ${position}`
    : `${checkpoint} · ${position} of ${blockCount}`;
};
