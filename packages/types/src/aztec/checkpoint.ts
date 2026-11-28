import { z } from "zod";
import { ethAddressSchema, hexStringSchema } from "../general.js";
import { chicmozL2NativeBlockStatusSchema } from "./l2Block.js";
import { frSchema } from "./utils.js";

// Hard caps of the checkpoint responses. A checkpoint holds at most 72 blocks
// (MAX_BLOCKS_PER_CHECKPOINT), but the API lists the blocks a node labelled,
// up to its own cap, so only that cap is enforced.
export const CHECKPOINT_BLOCKS_MAX = 256;
export const CHECKPOINT_PROOFS_MAX = 256;
export const CHECKPOINT_OTHER_PROPOSALS_MAX = 32;

const CHECKPOINT_NUMBER_MAX = 2n ** 63n - 1n;

/**
 * Whether `value` is a checkpoint number the API accepts: 1 to 19 decimal
 * digits and at most the int8 maximum, checked as text before any conversion.
 */
export const isCheckpointNumberString = (value: string): boolean =>
  /^[0-9]{1,19}$/.test(value) && BigInt(value) <= CHECKPOINT_NUMBER_MAX;

const checkpointNumberSchema = z.coerce.bigint().nonnegative();
const blockHeightSchema = z.coerce.bigint().nonnegative();
const unixMsSchema = z.number().int().nonnegative();
// L1 block and transaction hashes, which the UI puts into block-explorer link
// paths.
const l1HashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export const chicmozL2CheckpointProposalSchema = z.object({
  l1BlockNumber: z.coerce.bigint().nonnegative(),
  l1BlockHash: l1HashSchema,
  l1BlockTimestamp: unixMsSchema.nullish(),
  l1TransactionHash: l1HashSchema.nullish(),
  l1ContractAddress: ethAddressSchema,
  isFinalized: z.boolean(),
});

export type ChicmozL2CheckpointProposal = z.infer<
  typeof chicmozL2CheckpointProposalSchema
>;

export const chicmozL2CheckpointProofSchema = z.object({
  proverId: ethAddressSchema,
  lastCheckpointNumber: checkpointNumberSchema.describe(
    "The last checkpoint the proof covers; it covers every checkpoint of its epoch up to this one.",
  ),
  l1BlockNumber: z.coerce.bigint().nonnegative(),
  l1BlockHash: l1HashSchema,
  l1BlockTimestamp: unixMsSchema.nullish(),
  l1TransactionHash: l1HashSchema.nullish(),
  isFinalized: z.boolean(),
});

export type ChicmozL2CheckpointProof = z.infer<
  typeof chicmozL2CheckpointProofSchema
>;

export const chicmozL2CheckpointBlockSchema = z.object({
  height: blockHeightSchema,
  hash: hexStringSchema,
  indexWithinCheckpoint: z.number().int().nonnegative().nullable(),
  txCount: z.number().int().nonnegative(),
  timestamp: unixMsSchema,
});

export type ChicmozL2CheckpointBlock = z.infer<
  typeof chicmozL2CheckpointBlockSchema
>;

export const chicmozL2CheckpointOtherProposalSchema = z.object({
  archive: frSchema,
  l1BlockNumber: z.coerce.bigint().nonnegative(),
  l1TransactionHash: l1HashSchema.nullish(),
});

export type ChicmozL2CheckpointOtherProposal = z.infer<
  typeof chicmozL2CheckpointOtherProposalSchema
>;

export const chicmozL2CheckpointSummarySchema = z.object({
  checkpointNumber: checkpointNumberSchema,
  slot: z.number().int().nonnegative(),
  epoch: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe("Null until the rollup's epoch length is known."),
  status: chicmozL2NativeBlockStatusSchema.describe(
    "Native status of the checkpoint's last block.",
  ),
  firstBlock: blockHeightSchema,
  lastBlock: blockHeightSchema,
  blockCount: z.number().int().positive(),
  archiveRoot: frSchema
    .nullable()
    .describe(
      "Archive root of the block that carries the L1 proposal; null while no proposal matches a stored canonical block.",
    ),
  proposedOnL1: chicmozL2CheckpointProposalSchema
    .nullable()
    .describe("Null while no L1 proposal matches the checkpoint."),
});

export type ChicmozL2CheckpointSummary = z.infer<
  typeof chicmozL2CheckpointSummarySchema
>;

export const chicmozL2CheckpointSchema =
  chicmozL2CheckpointSummarySchema.extend({
    blocks: z
      .array(chicmozL2CheckpointBlockSchema)
      .max(CHECKPOINT_BLOCKS_MAX)
      .describe("Lowest height first."),
    proofs: z
      .array(chicmozL2CheckpointProofSchema)
      .max(CHECKPOINT_PROOFS_MAX)
      .describe(
        "Every proof finalized on Ethereum that covers the checkpoint, earliest L1 block first. Empty until a proof is finalized, also while the status says proven.",
      ),
    otherProposals: z
      .array(chicmozL2CheckpointOtherProposalSchema)
      .max(CHECKPOINT_OTHER_PROPOSALS_MAX)
      .describe(
        "Proposals of this number whose archive root no stored canonical block of this rollup version carries, newest first.",
      ),
  });

export type ChicmozL2Checkpoint = z.infer<typeof chicmozL2CheckpointSchema>;
