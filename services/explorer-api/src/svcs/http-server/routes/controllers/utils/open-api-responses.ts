import {
  CHECKPOINT_BLOCKS_MAX,
  CHECKPOINT_OTHER_PROPOSALS_MAX,
  CHECKPOINT_PROOFS_MAX,
  EPOCH_CHECKPOINTS_MAX,
  chicmozChainInfoSchema,
  chicmozContractInstanceBalanceSchema,
  chicmozFeeRecipientSchema,
  chicmozL1GenericContractEventSchema,
  chicmozL1L2ValidatorExitSchema,
  chicmozL1L2ValidatorHistorySchema,
  chicmozL1L2ValidatorObservationSchema,
  chicmozL1L2ValidatorStateSchema,
  chicmozL1ValidatorL1EventSchema,
  chicmozL1ValidatorL1EventsSchema,
  chicmozL1ValidatorLatestL1EventSchema,
  chicmozL2BlockLightSchema,
  chicmozL2CheckpointBlockSchema,
  chicmozL2CheckpointOtherProposalSchema,
  chicmozL2CheckpointProofSchema,
  chicmozL2CheckpointProposalSchema,
  chicmozL2CheckpointSchema,
  chicmozL2CheckpointSummarySchema,
  chicmozL2ContractClassRegisteredEventSchema,
  chicmozL2ContractInstanceDeployedEventSchema,
  chicmozL2EpochSchema,
  chicmozL2EpochSummarySchema,
  chicmozL2ContractInstanceDeployerMetadataSchema,
  chicmozL2ContractInstanceVerifiedDeploymentArgumentsSchema,
  chicmozL2PendingTxSchema,
  chicmozL2PrivateFunctionBroadcastedEventSchema,
  chicmozL2RpcNodeErrorSchema,
  chicmozL2TipsHealthSchema,
  chicmozL2TxEffectDeluxeSchema,
  chicmozL2UtilityFunctionBroadcastedEventSchema,
  chicmozReorgSchema,
  chicmozSearchResultsSchema,
  publicChicmozL2RpcNodeDeluxeSchema,
  publicChicmozL2RpcNodeSchema,
  uiBlockTableSchema,
  uiTxEffectTableSchema,
} from "@chicmoz-pkg/types";
import { z } from "zod";
import { logger } from "../../../../../logger.js";
import { toOpenApiSchema } from "./openapi-schema.js";

// TODO: this whole set-up should be done at runtime (start up)
// TODO: bigints should be handled better

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getResponse = (zodSchema: z.ZodType<any, any>, name?: string) => {
  let schema: unknown = {};
  try {
    schema = toOpenApiSchema(zodSchema, "output");
  } catch (e) {
    logger.error(
      `Failed to generate OpenAPI schema for ${name}: ${(e as Error).stack}`,
    );
    schema = {
      type: "object",
      description:
        "Schema generation failed (likely bigint). Response is still JSON.",
    };
  }

  return {
    "200": {
      description: "Successful response",
      content: {
        "application/json": {
          schema,
        },
      },
    },
  };
};

const cleanedCheckpointNumberSchema = z
  .string()
  .nullish()
  .describe(
    "Number of the checkpoint that holds the block, as a decimal string. A block can carry it before the checkpoint is published to L1. Null when the block was stored without a checkpoint number and index from its node.",
  );

const cleanedBlockSchema = chicmozL2BlockLightSchema.extend({
  height: z.string(), // Convert height from BigInt to string
  checkpointNumber: cleanedCheckpointNumberSchema,
  // Without its catch, whose null fallback would be documented as a default.
  indexWithinCheckpoint: chicmozL2BlockLightSchema.shape.indexWithinCheckpoint
    .unwrap()
    .describe(
      "Position of the block in its checkpoint, from 0. Null exactly when checkpointNumber is.",
    ),
  nativeStatus: chicmozL2BlockLightSchema.shape.nativeStatus.describe(
    "Product-facing Aztec-native block status derived from current L2 tips. `checkpointed` is a native L2 tip bucket; on Aztec v4, upstream `finalized` may equal `proven`.",
  ),
  proposedOnL1: z
    .object({
      l1ContractAddress: z.string(),
      l1BlockNumber: z.string(), // Convert BigInt to string
      l1BlockTimestamp: z.number().optional().nullable(),
      l1BlockHash: z.string(),
      l1TransactionHash: z.string().optional().nullable(),
      isFinalized: z.boolean(),
      archive: z.string(),
    })
    .optional()
    .describe(
      "The L1 proposal of the block's checkpoint under the current rollup: the one whose archive root a canonical block of the block's slot carries, at or above the block and linked to it block by block. Absent for an orphaned block, for a block without a checkpoint number, and for a block above the last one the proposal covers. Shown before Ethereum finalizes it, with `isFinalized` false.",
    ),
  proofVerifiedOnL1: z
    .object({
      l1ContractAddress: z.string(),
      l1BlockNumber: z.string(), // Convert BigInt to string
      l1BlockTimestamp: z.number().optional().nullable(),
      l1BlockHash: z.string(),
      l1TransactionHash: z.string().optional().nullable(),
      isFinalized: z.boolean(),
      proverId: z.string(),
    })
    .optional()
    .describe(
      "The earliest by L1 block of the finalized epoch proofs that cover the block's checkpoint. Absent until Ethereum finalizes such a proof, also while `nativeStatus` already says proven, and whenever `proposedOnL1` is absent.",
    ),
  header: chicmozL2BlockLightSchema.shape.header.extend({
    totalFees: z.string(),
    totalManaUsed: z.string(), // Convert manaUsed from BigInt to string
  }),
});
export const blockResponse = getResponse(cleanedBlockSchema, "block");
export const blockResponseArray = getResponse(
  z.array(cleanedBlockSchema),
  "blockArray",
);

const describedAs = <T extends z.ZodType>(schema: T, source: z.ZodType): T =>
  source.description ? schema.describe(source.description) : schema;
// A bigint field as the decimal string it is sent as.
const decimalString = (field: z.ZodType) =>
  describedAs(z.string().regex(/^[0-9]+$/), field);
const { shape: summaryShape } = chicmozL2CheckpointSummarySchema;
const { shape: detailShape } = chicmozL2CheckpointSchema;
const cleanedCheckpointSummarySchema = chicmozL2CheckpointSummarySchema.extend({
  checkpointNumber: decimalString(summaryShape.checkpointNumber),
  firstBlock: decimalString(summaryShape.firstBlock),
  lastBlock: decimalString(summaryShape.lastBlock),
  proposedOnL1: describedAs(
    chicmozL2CheckpointProposalSchema
      .extend({
        l1BlockNumber: decimalString(
          chicmozL2CheckpointProposalSchema.shape.l1BlockNumber,
        ),
      })
      .nullable(),
    summaryShape.proposedOnL1,
  ),
});
const cleanedCheckpointProofSchema = chicmozL2CheckpointProofSchema.extend({
  lastCheckpointNumber: decimalString(
    chicmozL2CheckpointProofSchema.shape.lastCheckpointNumber,
  ),
  l1BlockNumber: decimalString(
    chicmozL2CheckpointProofSchema.shape.l1BlockNumber,
  ),
});
const cleanedCheckpointSchema = cleanedCheckpointSummarySchema.extend({
  blocks: describedAs(
    z
      .array(
        chicmozL2CheckpointBlockSchema.extend({
          height: decimalString(chicmozL2CheckpointBlockSchema.shape.height),
        }),
      )
      .max(CHECKPOINT_BLOCKS_MAX),
    detailShape.blocks,
  ),
  proofs: describedAs(
    z.array(cleanedCheckpointProofSchema).max(CHECKPOINT_PROOFS_MAX),
    detailShape.proofs,
  ),
  otherProposals: describedAs(
    z
      .array(
        chicmozL2CheckpointOtherProposalSchema.extend({
          l1BlockNumber: decimalString(
            chicmozL2CheckpointOtherProposalSchema.shape.l1BlockNumber,
          ),
        }),
      )
      .max(CHECKPOINT_OTHER_PROPOSALS_MAX),
    detailShape.otherProposals,
  ),
});
export const checkpointResponse = getResponse(
  cleanedCheckpointSchema,
  "checkpoint",
);
export const checkpointSummaryResponseArray = getResponse(
  z.array(cleanedCheckpointSummarySchema),
  "checkpointSummaryArray",
);

const { shape: epochShape } = chicmozL2EpochSchema;
const cleanedEpochSummarySchema = chicmozL2EpochSummarySchema.extend({
  firstCheckpoint: decimalString(epochShape.firstCheckpoint),
  lastCheckpoint: decimalString(epochShape.lastCheckpoint),
  firstBlock: decimalString(epochShape.firstBlock),
  lastBlock: decimalString(epochShape.lastBlock),
  proofs: describedAs(
    z.array(cleanedCheckpointProofSchema).max(CHECKPOINT_PROOFS_MAX),
    epochShape.proofs,
  ),
});
const cleanedEpochSchema = cleanedEpochSummarySchema.extend({
  checkpoints: describedAs(
    z.array(cleanedCheckpointSummarySchema).max(EPOCH_CHECKPOINTS_MAX),
    epochShape.checkpoints,
  ),
});
export const epochResponse = getResponse(cleanedEpochSchema, "epoch");
export const epochSummaryResponseArray = getResponse(
  z.array(cleanedEpochSummarySchema),
  "epochSummaryArray",
);

// The feeRecipientResponseArray already has the correct fix
// with feesReceived converted to string:
export const feeRecipientResponseArray = getResponse(
  z.array(
    chicmozFeeRecipientSchema.extend({
      feesReceived: z.string(),
    }),
  ),
  "feeRecipientArray",
);

// Clean BigInt fields in TxEffectDeluxe schema
const cleanedTxEffectDeluxeSchema = chicmozL2TxEffectDeluxeSchema.extend({
  blockHeight: z.string(), // Convert BigInt to string
});

export const txEffectResponse = getResponse(
  cleanedTxEffectDeluxeSchema,
  "txEffect",
);
export const txEffectResponseArray = getResponse(
  z.array(cleanedTxEffectDeluxeSchema),
  "txEffectArray",
);

export const txResponse = getResponse(chicmozL2PendingTxSchema, "tx");
export const txResponseArray = getResponse(
  z.array(chicmozL2PendingTxSchema),
  "txArray",
);

const cleanedContractClassSchema =
  chicmozL2ContractClassRegisteredEventSchema.extend({
    blockHeight: z
      .string()
      .optional()
      .describe("Height of the registering block, `blockHash`"),
  });

export const contractClassResponse = getResponse(
  cleanedContractClassSchema,
  "contractClass",
);
export const contractClassResponseArray = getResponse(
  z.array(cleanedContractClassSchema),
  "contractClassArray",
);

export const contractClassPrivateFunctionResponse = getResponse(
  chicmozL2PrivateFunctionBroadcastedEventSchema,
  "contractClassPrivateFunction",
);
export const contractClassPrivateFunctionResponseArray = getResponse(
  z.array(chicmozL2PrivateFunctionBroadcastedEventSchema),
  "contractClassPrivateFunctionArray",
);

export const contractClassUtilityFunctionResponse = getResponse(
  chicmozL2UtilityFunctionBroadcastedEventSchema,
  "contractClassUtilityFunction",
);
export const contractClassUtilityFunctionResponseArray = getResponse(
  z.array(chicmozL2UtilityFunctionBroadcastedEventSchema),
  "contractClassUtilityFunctionArray",
);

// For lazy schemas, we need to create a non-lazy version for OpenAPI generation
const cleanedContractInstanceDeluxeSchema = z.object({
  ...chicmozL2ContractInstanceDeployedEventSchema.shape,
  ...chicmozL2ContractClassRegisteredEventSchema.shape,
  blockHeight: z
    .string()
    .optional()
    .describe("Height of the deploying block, `blockHash`"),
  isOrphaned: z.boolean(),
  deployerMetadata: chicmozL2ContractInstanceDeployerMetadataSchema.optional(),
  verifiedDeploymentArguments:
    chicmozL2ContractInstanceVerifiedDeploymentArgumentsSchema.optional(),
});

export const contractInstanceResponse = getResponse(
  cleanedContractInstanceDeluxeSchema,
  "contractInstance",
);
export const contractInstanceResponseArray = getResponse(
  z.array(cleanedContractInstanceDeluxeSchema),
  "contractInstanceArray",
);

const cleanedContractInstanceBalanceSchema =
  chicmozContractInstanceBalanceSchema.extend({
    balance: z.string(), // Convert BigInt to string
  });

export const contractInstanceBalanceResponse = getResponse(
  cleanedContractInstanceBalanceSchema,
  "contractInstanceBalance",
);

export const contractInstanceWithBalanceResponse = getResponse(
  cleanedContractInstanceBalanceSchema,
  "contractInstanceWithBalance",
);

export const contractInstanceBalanceHistoryResponse = getResponse(
  z.array(cleanedContractInstanceBalanceSchema),
  "contractInstanceBalanceHistory",
);

export const contractInstanceBalanceResponseArray = getResponse(
  z.array(cleanedContractInstanceBalanceSchema),
  "contractInstanceBalanceArray",
);

export const verifiedContractInstanceResponse = getResponse(
  chicmozL2ContractInstanceDeployerMetadataSchema,
  "verifiedContractInstance",
);
export const verifiedContractInstanceResponseArray = getResponse(
  z.array(chicmozL2ContractInstanceDeployerMetadataSchema),
  "verifiedContractInstanceArray",
);

const searchResultsSchema = chicmozSearchResultsSchema.unwrap();
const { shape: searchShape } = searchResultsSchema.shape.results;
const cleanedSearchResultsSchema = searchResultsSchema.extend({
  results: searchResultsSchema.shape.results.extend({
    checkpoints: z.array(
      z.object({
        checkpointNumber: decimalString(summaryShape.checkpointNumber),
      }),
    ),
    epochs: searchShape.epochs.unwrap(),
  }),
});
export const searchResultResponse = getResponse(
  cleanedSearchResultsSchema,
  "searchResult",
);

const cleanedUiBlockTableSchema = uiBlockTableSchema.extend({
  height: z.string(),
  checkpointNumber: cleanedCheckpointNumberSchema,
});

export const uiBlockTableResponseArray = getResponse(
  z.array(cleanedUiBlockTableSchema),
  "uiBlockTableArray",
);

const cleanedUiTxEffectTableSchema = uiTxEffectTableSchema.extend({
  blockNumber: z.string(),
});

export const uiTxEffectTableResponseArray = getResponse(
  z.array(cleanedUiTxEffectTableSchema),
  "uiTxEffectTableArray",
);

const cleanedValidatorSchema = chicmozL1L2ValidatorStateSchema.extend({
  stake: z.string(),
  statusAsOf: chicmozL1L2ValidatorObservationSchema
    .extend({ l1BlockNumber: z.string().optional() })
    .optional(),
  exit: chicmozL1L2ValidatorExitSchema
    .extend({ amount: z.string() })
    .optional(),
});
export const l1L2ValidatorResponse = getResponse(
  cleanedValidatorSchema,
  "l1L2Validator",
);
export const l1L2ValidatorResponseArray = getResponse(
  z.array(cleanedValidatorSchema),
  "l1L2ValidatorArray",
);
export const l1L2ValidatorHistoryResponse = getResponse(
  chicmozL1L2ValidatorHistorySchema,
  "l1L2ValidatorHistory",
);

const cleanedValidatorL1EventSchema = chicmozL1ValidatorL1EventSchema.extend({
  l1BlockNumber: z.string(),
});
export const l1ValidatorL1EventsResponse = getResponse(
  chicmozL1ValidatorL1EventsSchema.extend({
    events: z.array(cleanedValidatorL1EventSchema),
  }),
  "l1ValidatorL1Events",
);
export const l1ValidatorLatestL1EventsResponse = getResponse(
  z.array(
    chicmozL1ValidatorLatestL1EventSchema.extend({ l1BlockNumber: z.string() }),
  ),
  "l1ValidatorLatestL1Events",
);

// Clean BigInt fields in Reorg schema. `.extend()` returns a schema without
// the record's description, so it is carried over.
const cleanedReorgSchema = chicmozReorgSchema
  .extend({
    height: z.string(), // Convert height from BigInt to string
  })
  .meta(chicmozReorgSchema.meta() ?? {});
export const reorgResponse = getResponse(cleanedReorgSchema, "reorg");
export const reorgResponseArray = getResponse(
  z.array(cleanedReorgSchema),
  "reorgArray",
);

const cleanedRpcNodeDeluxeSchema = publicChicmozL2RpcNodeDeluxeSchema.extend({
  rollupVersion: z.string(), // Convert BigInt to string
});

export const rpcNodeResponse = getResponse(
  cleanedRpcNodeDeluxeSchema,
  "l2RpcNodeDeluxe",
);

const cleanedRpcNodeSchema = publicChicmozL2RpcNodeSchema.extend({
  rollupVersion: z.string(), // Convert BigInt to string
});

export const rpcNodeResponseArray = getResponse(
  z.array(cleanedRpcNodeSchema),
  "l2RpcNodeArrayDeluxe",
);

export const rpcNodeErrorResponseArray = getResponse(
  z.array(chicmozL2RpcNodeErrorSchema),
  "l2RpcNodeErrorArray",
);

const cleanedChainInfoSchema = chicmozChainInfoSchema.extend({
  rollupVersion: z.string(), // Convert BigInt to string
});

export const chainInfoResponse = getResponse(
  cleanedChainInfoSchema,
  "chainInfo",
);

export const l2TipsHealthResponse = getResponse(
  chicmozL2TipsHealthSchema,
  "l2TipsHealth",
);

export const chainErrorsResponse = rpcNodeErrorResponseArray;

const cleanedContractEventsSchema = chicmozL1GenericContractEventSchema.extend({
  l1BlockNumber: z.string(), // Convert BigInt to string
  l1BlockTimestamp: z.string(), // Convert Date to string
  eventArgs: z.record(z.string(), z.unknown()).optional(),
});

export const contractEventsResponse = getResponse(
  cleanedContractEventsSchema,
  "contractEvents",
);
