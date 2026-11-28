import { type BlockStatusKey } from "~/components/common";

// Proofs are listed only once Ethereum has finalized them. A finalized
// checkpoint can still list none: its proof may not be stored, or not be
// attributable while the rollup's epoch length is unknown.
export const PROOF_AWAITS_FINALITY =
  "the proof transaction appears once Ethereum finalizes it";
const NO_FINALIZED_PROOF = "no finalized proof transaction available";

/** What to show in place of a proof transaction that is not listed. */
export const unlistedProofNote = (
  status: BlockStatusKey,
): string | undefined => {
  switch (status) {
    case "proven":
      return PROOF_AWAITS_FINALITY;
    case "finalized":
      return NO_FINALIZED_PROOF;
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
