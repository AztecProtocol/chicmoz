import { type BlockStatusKey } from "~/components/common";

// Proofs are listed only once Ethereum has finalized them, about 15 minutes
// after the node reports the checkpoint proven. Once the node reports it
// finalized, Ethereum has finalized its proof, so none listed means none was
// recorded.
export const PROOF_AWAITS_FINALITY =
  "the proof transaction appears once Ethereum finalizes it";
const NO_PROOF_RECORDED = "no proof transaction recorded";

/** What to show in place of a proof transaction that is not listed. */
export const unlistedProofNote = (
  status: BlockStatusKey,
): string | undefined => {
  switch (status) {
    case "proven":
      return PROOF_AWAITS_FINALITY;
    case "finalized":
      return NO_PROOF_RECORDED;
    default:
      return undefined;
  }
};

export const l1FinalityLabel = (isFinalized: boolean): string =>
  isFinalized ? "finalized on Ethereum" : "not yet finalized on Ethereum";

/**
 * "Checkpoint 33600 · block 2 of 6". The index is 0-based on the wire; the
 * count is shown only when the caller knows the checkpoint lists the block.
 */
export const checkpointPositionLabel = (
  checkpointNumber: bigint,
  indexWithinCheckpoint: number | null | undefined,
  blockCount?: number,
): string => {
  const checkpoint = `Checkpoint ${checkpointNumber.toString()}`;
  if (indexWithinCheckpoint === null || indexWithinCheckpoint === undefined) {
    return checkpoint;
  }
  const position = `block ${indexWithinCheckpoint + 1}`;
  return blockCount === undefined
    ? `${checkpoint} · ${position}`
    : `${checkpoint} · ${position} of ${blockCount}`;
};
