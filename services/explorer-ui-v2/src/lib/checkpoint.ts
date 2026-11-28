import { type BlockStatusKey } from "~/components/common";

// Proofs are listed only once Ethereum has finalized them, about 15 minutes
// after the node reports the checkpoint proven.
export const PROOF_AWAITS_FINALITY =
  "the proof transaction appears once Ethereum finalizes it";

export const isProvenStatus = (status: BlockStatusKey): boolean =>
  status === "proven" || status === "finalized";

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
