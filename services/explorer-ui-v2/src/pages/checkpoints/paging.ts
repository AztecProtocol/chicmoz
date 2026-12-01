import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";

export const PAGE_SIZE = 20;

/** The rollup's first proposed checkpoint, the lowest number the list holds. */
export const LOWEST_CHECKPOINT = 1n;

/** The row grid of a checkpoint list; one epoch's has no epoch column. */
export const checkpointColumns = (ofOneEpoch: boolean | undefined) =>
  ofOneEpoch ? "epoch-checkpoint-cols" : "checkpoints-cols";

export const checkpointNumberOf = (row: ChicmozL2CheckpointSummary) =>
  row.checkpointNumber;
