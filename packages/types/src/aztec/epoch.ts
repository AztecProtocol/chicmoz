import { z } from "zod";
import {
  CHECKPOINT_PROOFS_MAX,
  chicmozL2CheckpointBlockSchema,
  chicmozL2CheckpointProofSchema,
  chicmozL2CheckpointSummarySchema,
  isCheckpointNumberString,
} from "./checkpoint.js";

/** `MAX_CHECKPOINTS_PER_EPOCH`, the most checkpoints an epoch response lists. */
export const EPOCH_CHECKPOINTS_MAX = 32;

/** Whether `value` is an epoch number the API accepts: the same form as a checkpoint number's. */
export const isEpochNumberString = isCheckpointNumberString;

const { shape: checkpoint } = chicmozL2CheckpointSummarySchema;
const { shape: block } = chicmozL2CheckpointBlockSchema;

export const chicmozL2EpochSummarySchema = z.object({
  epochNumber: z.number().int().nonnegative(),
  epochDuration: z
    .number()
    .int()
    .positive()
    .describe("Slots per epoch of the current rollup."),
  firstSlot: z.number().int().nonnegative(),
  lastSlot: z.number().int().nonnegative(),
  ended: z
    .boolean()
    .describe(
      "Whether the highest canonical block of this rollup version, by height, has a slot after `lastSlot`.",
    ),
  status: checkpoint.status.describe(
    "Native status of the epoch's last block.",
  ),
  firstCheckpoint: checkpoint.checkpointNumber,
  lastCheckpoint: checkpoint.checkpointNumber,
  checkpointCount: z.number().int().positive().max(EPOCH_CHECKPOINTS_MAX),
  firstBlock: checkpoint.firstBlock,
  lastBlock: checkpoint.lastBlock,
  blockCount: z
    .number()
    .int()
    .positive()
    .describe("The blocks of the epoch's checkpoints, as each lists them."),
  txCount: z.number().int().nonnegative(),
  firstBlockTimestamp: block.timestamp,
  lastBlockTimestamp: block.timestamp,
  proofs: z
    .array(chicmozL2CheckpointProofSchema)
    .max(CHECKPOINT_PROOFS_MAX)
    .describe(
      "Every proof finalized on Ethereum that covers a checkpoint of the epoch, earliest L1 block first. Empty until a proof is finalized, also while the status says proven.",
    ),
});

export type ChicmozL2EpochSummary = z.infer<typeof chicmozL2EpochSummarySchema>;

export const chicmozL2EpochSchema = chicmozL2EpochSummarySchema.extend({
  checkpoints: z
    .array(chicmozL2CheckpointSummarySchema)
    .max(EPOCH_CHECKPOINTS_MAX)
    .describe("Lowest number first."),
});

export type ChicmozL2Epoch = z.infer<typeof chicmozL2EpochSchema>;
