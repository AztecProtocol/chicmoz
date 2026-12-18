import { Fr } from "@aztec-labs/aztec.js/fields";
import { verifyInstanceDeploymentPayloadSchema } from "@chicmoz-pkg/contract-verification";
import {
  L1_VALIDATOR_LATEST_EVENTS_ATTESTERS_MAX,
  NODE_ENV,
  NodeEnv,
  PUBLIC_CALL_REQUESTS_PAGING,
  chicmozL2ContractInstanceDeployerMetadataSchema,
  chicmozL2RpcNodeSchema,
  chicmozSearchQuerySchema,
  contractStandardSchema,
  ethAddressSchema,
  hexStringSchema,
  isCheckpointNumberString,
  proposalStateSchema,
  uiBlockStatusFilterSchema,
} from "@chicmoz-pkg/types";
import { frSchema } from "@chicmoz-pkg/types/build/aztec/utils.js";
import { z } from "zod";

export const heightOrHash = "heightOrHash";
export const blockHeight = "blockHeight";
export const blockHash = "blockHash";
export const txEffectIndex = "txEffectIndex";
export const txEffectHash = "txEffectHash";
export const address = "address";
export const contractClassId = "contractClassId";
export const version = "version";
export const functionSelector = "functionSelector";
export const artifactHash = "artifactHash";
export const jobId = "jobId";
export const checkpointNumber = "checkpointNumber";
export const epochNumber = "epochNumber";

export const paths = {
  latestHeight: "/l2/latest-height",
  latestBlock: "/l2/blocks/latest",
  block: `/l2/blocks/:${heightOrHash}`,
  blocks: "/l2/blocks",
  blocksByNativeStatus: "/l2/blocks/by-status",
  orphanedBlocks: "/l2/blocks/orphaned",
  orphanedBlocksLimited: "/l2/blocks/orphans",
  reorgs: "/l2/reorgs",

  checkpoints: "/l2/checkpoints",
  checkpoint: `/l2/checkpoints/:${checkpointNumber}`,
  epochs: "/l2/epochs",
  epoch: `/l2/epochs/:${epochNumber}`,

  txEffects: "/l2/tx-effects",
  txEffectsByBlockHeight: `/l2/blocks/:${blockHeight}/tx-effects`,
  txEffectByBlockHeightAndIndex: `/l2/blocks/:${blockHeight}/tx-effects/:${txEffectIndex}`,
  txEffectsByTxEffectHash: `/l2/tx-effects/:${txEffectHash}`,

  txs: "/l2/txs",
  txByHash: `/l2/txs/:${txEffectHash}`,

  publicCallRequestsByTxHash: `/l2/public-call-requests/:${txEffectHash}`,
  publicCallRequests: "/l2/public-call-requests",

  l2ToL1MsgsByTx: `/l2/l2-to-l1-msgs/tx/:${txEffectHash}`,
  l2ToL1MsgsByContract: `/l2/l2-to-l1-msgs/contract/:${address}`,
  l2ToL1MsgsByRecipient: `/l2/l2-to-l1-msgs/recipient/:${address}`,

  droppedTxByHash: `/l2/dropped-txs/:${txEffectHash}`,

  contractClass: `/l2/contract-classes/:${contractClassId}/versions/:${version}`,
  contractClassesByClassId: `/l2/contract-classes/:${contractClassId}`,
  contractClasses: `/l2/contract-classes`,
  contrctClassStandardArtifact: `/l2/contract-classes/:${contractClassId}/versions/:${version}/standard-artifact`,

  verifySource: `/l2/contract-classes/:${contractClassId}/versions/:${version}/verify-source`,
  verifySourceJob: `/l2/contract-classes/:${contractClassId}/versions/:${version}/verify-source/:${jobId}`,
  contractClassSource: `/l2/contract-classes/:${contractClassId}/versions/:${version}/source`,

  artifactsByArtifactHash: `/l2/artifacts/:${artifactHash}`,

  contractClassPrivateFunctions: `/l2/contract-classes/:${contractClassId}/private-functions`,
  contractClassPrivateFunction: `/l2/contract-classes/:${contractClassId}/private-functions/:${functionSelector}`,
  contractClassUtilityFunctions: `/l2/contract-classes/:${contractClassId}/utility-functions`,
  contractClassUtilityFunction: `/l2/contract-classes/:${contractClassId}/utility-functions/:${functionSelector}`,

  contractInstancesByContractClassId: `/l2/contract-classes/:${contractClassId}/contract-instances`,
  contractInstancesByBlockHash: `/l2/blocks/:${blockHash}/contract-instances`,
  contractInstancesWithAztecScanNotes:
    "/l2/contract-instances/with-aztec-scan-notes",
  contractInstance: `/l2/contract-instances/:${address}`,
  contractInstanceBalance: `/l2/contract-instances/:${address}/balance`,
  contractInstanceBalanceHistory: `/l2/contract-instances/:${address}/balance/history`,
  contractInstanceFpcRelationships: `/l2/contract-instances/:${address}/fpc-relationships`,
  contractInstanceFpcTransactions: `/l2/contract-instances/:${address}/fpc-transactions`,
  contractInstancesWithBalance: "/l2/contract-instances/with-balance",
  contractInstances: "/l2/contract-instances",

  search: "/l2/search",
  searchPublicLogs: "/l2/search/public-logs",

  feeRecipients: "/l2/fee-recipients",

  statsTotalTxEffects: "/l2/stats/total-tx-effects",
  statsTotalTxEffectsLast24h: "/l2/stats/tx-effects-last-24h",
  statsDroppedTxsLast24h: "/l2/stats/dropped-txs-last-24h",
  statsTotalContracts: "/l2/stats/total-contracts",
  statsTotalContractInstances: "/l2/stats/total-contract-instances",
  statsTotalContractInstancesByContractClassId: `/l2/stats/total-contract-instances/:${contractClassId}`,
  statsTotalContractsLast24h: "/l2/stats/total-contracts-last-24h",
  statsContractClassesSummary: "/l2/stats/contract-classes-summary",
  statsPublicCallRequestsSummary: "/l2/stats/public-call-requests-summary",
  statsAverageFees: "/l2/stats/average-fees",
  statsAverageBlockTime: "/l2/stats/average-block-time",
  statsAverageTxsPerBlock: "/l2/stats/average-txs-per-block",

  l1l2Validators: "/l1/l2-validators",
  l1l2ValidatorTotals: "/l1/l2-validators/totals",
  l1l2ValidatorsLatestL1Events: "/l1/l2-validators/l1-events-latest",
  l1l2Validator: "/l1/l2-validators/:attesterAddress",
  l1l2ValidatorHistory: "/l1/l2-validators/:attesterAddress/history",
  l1l2ValidatorL1Events: "/l1/l2-validators/:attesterAddress/l1-events",
  l1ContractEvents: "/l1/contract-events",
  l1ContractEventsHourlyCounts: "/l1/contract-events/hourly-counts",
  l1FeeJuicePortalDepositsByAddress: `/l1/fee-juice-portal-deposits/:${address}`,

  // Governance
  governanceProposals: "/l1/governance/proposals",
  governanceProposal: "/l1/governance/proposals/:proposalId",
  governanceProposalVotes: "/l1/governance/proposals/:proposalId/votes",
  governanceProposalSignals: "/l1/governance/proposals/:proposalId/signals",
  governanceSignals: "/l1/governance/signals",
  governanceSignalsByRound: "/l1/governance/signals/round/:round",
  governanceSignalsByPayload: "/l1/governance/signals/payload/:payloadAddress",
  governanceConfigurations: "/l1/governance/configurations",
  governanceProposerHistory: "/l1/governance/proposer-history",

  chainInfo: "/l2/info",
  l2Tips: "/l2/tips",
  rollupVersions: "/l2/rollup-versions",
  chainErrors: "/l2/errors",
  rpcNodes: "/l2/rpc-nodes",
  rpcNode: "/l2/rpc-nodes/:rpcNodeName",

  uiBlockTable: "/l2/ui/blocks-for-table",
  uiTxEffectTable: "/l2/ui/tx-effects-for-table",
  uiTxEffectTableByBlockHeight: "/l2/ui/tx-effects-for-table/:blockHeight",
};

/** An Express route path as an OpenAPI path template: `:name` is `{name}`. */
export const toOpenApiPath = (path: string) =>
  path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

// A request number is bounded by the column it reaches: Postgres refuses a
// parameter its column cannot hold, and the request ends in a 500.

/**
 * A non-negative number an int8 column holds, checked as decimal text:
 * BigInt() also reads hex, octal, binary and blank text.
 */
const int8NumberSchema = z
  .string()
  .refine(isCheckpointNumberString, {
    message:
      "Must be a decimal number of at most 19 digits, at most 9223372036854775807",
  })
  .transform((value) => BigInt(value));

/** An integer in plain decimal digits: no sign, fraction, exponent or "Infinity". */
const decimalIntegerSchema = (min: number, max: number) =>
  z
    .string()
    .regex(/^[0-9]{1,16}$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

const INT4_MAX = 2 ** 31 - 1;
const pageOffsetSchema = decimalIntegerSchema(0, Number.MAX_SAFE_INTEGER);

export const getBlockByHeightOrHashSchema = z.object({
  params: z.object({
    [heightOrHash]: hexStringSchema.or(int8NumberSchema),
  }),
});

export const getBlocksSchema = z.object({
  query: z.object({
    from: int8NumberSchema.optional(),
    to: int8NumberSchema.optional(),
  }),
});

const pageLimitSchema = (max: number, defaultLimit: number) =>
  z
    .string()
    .regex(/^[0-9]{1,2}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(max))
    .default(defaultLimit);

export const getCheckpointSchema = z.object({
  params: z.object({
    [checkpointNumber]: int8NumberSchema,
  }),
});

export const getCheckpointsSchema = z.object({
  query: z.object({
    from: int8NumberSchema.optional(),
    limit: pageLimitSchema(50, 20),
  }),
});

export const getEpochSchema = z.object({
  params: z.object({
    [epochNumber]: int8NumberSchema,
  }),
});

export const getEpochsSchema = z.object({
  query: z.object({
    from: int8NumberSchema.optional(),
    limit: pageLimitSchema(12, 10),
  }),
});

export const getUiBlocksSchema = z.object({
  query: z.object({
    from: int8NumberSchema.optional(),
    to: int8NumberSchema.optional(),
    status: uiBlockStatusFilterSchema.optional(),
  }),
});

export const getTxEffectsByBlockHeightSchema = z.object({
  params: z.object({
    [blockHeight]: int8NumberSchema,
  }),
});

export const getTxEffectByBlockHeightAndIndexSchema = z.object({
  params: z.object({
    [blockHeight]: int8NumberSchema,
    [txEffectIndex]: decimalIntegerSchema(0, INT4_MAX),
  }),
});

export const getTxEffectsByTxHashSchema = z.object({
  params: z.object({
    [txEffectHash]: hexStringSchema,
  }),
});

/**
 * One 32-byte address after a lowercase "0x", as hexStringSchema takes it, its
 * digits in any letter case and then lowercased: addresses are stored
 * lowercase, and the lookup and the cache key must both see that one form.
 */
const queryAztecAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((address) => address.toLowerCase());

const publicCallRequestsFilterSchema = z.object({
  contractAddress: queryAztecAddressSchema.optional(),
  senderAddress: queryAztecAddressSchema.optional(),
});

export const getPublicCallRequestsSchema = z.object({
  query: publicCallRequestsFilterSchema.extend({
    limit: decimalIntegerSchema(
      1,
      PUBLIC_CALL_REQUESTS_PAGING.maxLimit,
    ).default(PUBLIC_CALL_REQUESTS_PAGING.defaultLimit),
    offset: decimalIntegerSchema(
      0,
      PUBLIC_CALL_REQUESTS_PAGING.maxOffset,
    ).default(0),
  }),
});

export const getPublicCallRequestsSummarySchema = z.object({
  query: publicCallRequestsFilterSchema,
});

export const getL2ToL1MsgsByAddressSchema = z.object({
  params: z.object({
    [address]: hexStringSchema,
  }),
});

const contractIncludeArtifactJson = z.object({
  includeArtifactJson: z.coerce.boolean().optional(),
});

export const getContractInstanceSchema = z.object({
  params: z.object({
    [address]: hexStringSchema,
  }),
  query: contractIncludeArtifactJson,
});

export const getContractInstancesSchema = z.object({
  query: z.object({
    fromHeight: int8NumberSchema.optional(),
    toHeight: int8NumberSchema.optional(),
    offset: pageOffsetSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    verified: z.coerce.boolean().optional(),
    protocol: z.coerce.boolean().optional(),
  }),
});

export const getContractInstancesByBlockHashSchema = z.object({
  params: z.object({
    [blockHash]: hexStringSchema,
  }),
  query: contractIncludeArtifactJson,
});

// A class version as stored: an integer from 1. Postgres refuses a fraction,
// and the class lookup reads 0 as no version and answers the latest.
const classVersionSchema = z.coerce.number().int().positive();

export const getContractClassSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
    [version]: classVersionSchema,
  }),
  query: contractIncludeArtifactJson,
});

export const getContractClassIdSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
  }),
});
export const getContractClassesByCurrentClassIdSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
  }),
});

export const getContractClassesSchema = z.object({
  query: z.object({
    verifiedSourceOnly: z.coerce.boolean().optional(),
    offset: pageOffsetSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    verified: z.coerce.boolean().optional(),
    protocol: z.coerce.boolean().optional(),
  }),
});

export const getArtifactsByArtifactHashSchema = z.object({
  params: z.object({
    [artifactHash]: hexStringSchema,
  }),
});

export const postContrctClassStandardArtifactSchema = z.object({
  params: getContractClassSchema.shape.params,
  body: contractStandardSchema,
});

export const getContractClassPrivateFunctionsSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
  }),
});
export const getContractClassPrivateFunctionSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
    // Not decimal-only: Number() reads a selector written in hex too. Any safe
    // integer fits the bigint column.
    [functionSelector]: z.coerce.number().int().nonnegative(),
  }),
});

export const getContractClassUtilityFunctionsSchema =
  getContractClassPrivateFunctionsSchema;
export const getContractClassUtilityFunctionSchema =
  getContractClassPrivateFunctionSchema;

export const postContrctClassArtifactSchema = z.lazy(() => {
  return z.object({
    ...getContractClassSchema.shape,
    body: z.object({
      stringifiedArtifactJson: z.string(),
    }),
  });
});
export const getContractInstancesByCurrentContractClassIdSchema =
  getContractClassesByCurrentClassIdSchema;

export const getVerifiedContractInstanceSchema = getContractInstanceSchema;

// The seven 32-byte fields PublicKeys.fromString reads: it hex-decodes what
// follows an optional 0x up to the first character that is not hex, and needs
// 224 bytes, each field below the field modulus. What follows is not read, by
// it or here. Node's decoder reads a non-ASCII character by its low byte, so it
// takes some as hex digits; only ASCII ones pass here. Empty passes and is
// refused, as before, with the payload.
const PUBLIC_KEYS_FIELDS = /^(?:0x)?([0-9a-fA-F]{448})/;
const publicKeysStringSchema = z.string().refine(
  (value) => {
    if (value === "") {
      return true;
    }
    const fields = PUBLIC_KEYS_FIELDS.exec(value)?.[1];
    return (
      fields !== undefined &&
      Array.from({ length: 7 }, (_, i) =>
        BigInt(`0x${fields.slice(64 * i, 64 * i + 64)}`),
      ).every((field) => field < Fr.MODULUS)
    );
  },
  {
    message:
      "Expected seven 32-byte hex fields after an optional 0x, each below the field modulus",
  },
);

export const postVerifiedContractInstanceSchema = z.lazy(() => {
  let overrideAztecOriginNotes = {};
  if (NODE_ENV === NodeEnv.PROD) {
    overrideAztecOriginNotes = {
      reviewedAt: true,
      aztecScanNotes: true,
    };
  }
  return z.object({
    ...getContractInstanceSchema.shape,
    body: z.object({
      deployerMetadata: chicmozL2ContractInstanceDeployerMetadataSchema
        .omit({
          address: true,
          uploadedAt: true,
          ...overrideAztecOriginNotes,
        })
        .optional(),
      verifiedDeploymentArguments: verifyInstanceDeploymentPayloadSchema
        .unwrap()
        .extend({ publicKeysString: publicKeysStringSchema }),
    }),
  });
});

export const getSearchSchema = z.object({
  query: chicmozSearchQuerySchema,
});

export const getSearchPublicLogsSchema = z.object({
  query: z.object({
    frLogEntry: frSchema,
    index: z.coerce.number().int().nonnegative(),
  }),
});

export const getL1L2ValidatorSchema = z.object({
  params: z.object({
    attesterAddress: ethAddressSchema,
  }),
});

// Lowercased, so the lookup and the cache key see one form of the address.
const lowercaseEthAddressSchema = ethAddressSchema.transform((address) =>
  address.toLowerCase(),
);

export const getL1L2ValidatorL1EventsSchema = z.object({
  params: z.object({
    attesterAddress: lowercaseEthAddressSchema,
  }),
});

export const getL1L2ValidatorsLatestL1EventsSchema = z.object({
  query: z.object({
    /** Comma-separated; returned deduplicated and sorted, so one set has one cache key. */
    attesters: z
      .string()
      .transform((list) => list.split(","))
      .pipe(
        z
          .array(lowercaseEthAddressSchema)
          .min(1)
          .max(L1_VALIDATOR_LATEST_EVENTS_ATTESTERS_MAX),
      )
      .transform((attesters) => [...new Set(attesters)].sort()),
  }),
});

export const getL1ContractEventsHourlyCountsSchema = z.object({
  query: z.object({
    // Window in hours. 24h default matches the L1 events sparkline; capped
    // at 168h (7d) to bound the result set and DB scan.
    hours: z.coerce.number().int().min(1).max(168).optional().default(24),
  }),
});

export const getL1L2ValidatorsPaginatedSchema = z.object({
  query: z.object({
    // Cap raised from 100 → 1000 so the UI can fetch the full validator set
    // in a single roundtrip for client-side filter/search/sort. Server-side
    // q/status filtering is the longer-term fix; until then a higher cap
    // avoids the page-through-100s-at-a-time loop in useL1L2Validators.
    limit: decimalIntegerSchema(1, 1000).optional().default(20),
    offset: pageOffsetSchema.optional().default(0),
  }),
});

export const getRpcNodeSchema = z.object({
  params: z.object({
    rpcNodeName: chicmozL2RpcNodeSchema.shape.rpcNodeName,
  }),
});

export const getFeeJuicePortalDepositsByAddressSchema = z.object({
  params: z.object({
    [address]: hexStringSchema,
  }),
});

export const getContractInstanceBalanceSchema = z.object({
  params: getContractInstanceSchema.shape.params,
});

export const getContractInstanceFpcRelationshipsSchema = z.object({
  params: getContractInstanceSchema.shape.params,
});

export const getContractInstancesWithAztecScanNotesSchema = z.object({
  query: contractIncludeArtifactJson,
});

export const postVerifySourceSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
    [version]: classVersionSchema,
  }),
  body: z.object({
    githubUrl: z.string().url(),
    gitRef: z.string().optional(),
    subPath: z.string().optional(),
  }),
});

export const getVerifySourceJobSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
    [version]: classVersionSchema,
    [jobId]: z.string().uuid(),
  }),
});

export const getContractClassSourceSchema = z.object({
  params: z.object({
    [contractClassId]: hexStringSchema,
    [version]: classVersionSchema,
  }),
});

// ── Governance validation schemas ────────────────────────────────────────────

export const getGovernanceProposalsSchema = z.object({
  query: z.object({
    state: proposalStateSchema.optional(),
    from: z.coerce.number().optional(),
    to: z.coerce.number().optional(),
    offset: pageOffsetSchema.optional().default(0),
    limit: decimalIntegerSchema(1, 100).optional().default(20),
  }),
});

export const getGovernanceProposalSchema = z.object({
  params: z.object({
    proposalId: z.string(),
  }),
});

export const getGovernanceProposalVotesSchema = z.object({
  params: z.object({
    proposalId: z.string(),
  }),
  query: z.object({
    support: z.coerce.boolean().optional(),
    offset: pageOffsetSchema.optional().default(0),
    limit: decimalIntegerSchema(1, 100).optional().default(50),
  }),
});

export const getGovernanceProposalSignalsSchema = z.object({
  params: z.object({
    proposalId: z.string(),
  }),
  query: z.object({
    offset: pageOffsetSchema.optional().default(0),
    limit: decimalIntegerSchema(1, 100).optional().default(50),
  }),
});

export const getGovernanceSignalsSchema = z.object({
  query: z.object({
    payloadAddress: ethAddressSchema.optional(),
    round: int8NumberSchema.optional(),
    signaler: ethAddressSchema.optional(),
    offset: pageOffsetSchema.optional().default(0),
    limit: decimalIntegerSchema(1, 100).optional().default(50),
  }),
});

export const getGovernanceSignalsByRoundSchema = z.object({
  params: z.object({
    round: int8NumberSchema,
  }),
});

export const getGovernanceSignalsByPayloadSchema = z.object({
  params: z.object({
    payloadAddress: ethAddressSchema,
  }),
});

export const getGovernanceConfigurationsSchema = z.object({
  query: z.object({
    offset: pageOffsetSchema.optional().default(0),
    limit: decimalIntegerSchema(1, 100).optional().default(20),
  }),
});

export const getGovernanceProposerHistorySchema = z.object({
  query: z.object({
    offset: pageOffsetSchema.optional().default(0),
    limit: decimalIntegerSchema(1, 100).optional().default(20),
  }),
});
