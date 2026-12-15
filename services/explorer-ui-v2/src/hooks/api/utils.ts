import { type UseQueryResult } from "@tanstack/react-query";

/**
 * Polling tiers. We rely primarily on the websocket to invalidate relevant
 * caches (see `~/hooks/websocket`), so these intervals are safety-net polls,
 * not the main live-update path.
 */
export const LIVE_REFETCH_INTERVAL = 5_000; // tip, pending mempool
export const REFETCH_INTERVAL = 10_000; // "latest" tables and ticker feeds
export const SLOW_REFETCH_INTERVAL = 60_000; // lists that change slowly

/** Default staleTime applied by hooks that don't override it. */
export const DEFAULT_STALE_TIME = 10_000;
/** Long staleTime for aggregates (stats, chain-info, validators). */
export const LONG_STALE_TIME = 60_000;

/**
 * `staleTime` for a by-id lookup that answers `null` when not found: a
 * not-found answer is never fresh, so a page that mounts again asks again.
 */
export const staleUnlessNotFound =
  (staleTime: number) =>
  ({ state }: { state: { data?: unknown } }): number =>
    state.data === null ? 0 : staleTime;

/** A lookup's answer and the number of the read that gave it. */
export type ReadAnswer<T> = { value: T; read: number };

let lastRead = 0;
/** A read number larger than every one taken before it. */
export const nextRead = (): number => ++lastRead;
/** The latest read number taken; every read taken later is larger. */
export const latestRead = (): number => lastRead;

/** Runs `lookup`, numbering its answer with a read taken as it starts. */
export const readAnswer = async <T>(
  lookup: () => Promise<T>,
): Promise<ReadAnswer<T>> => {
  const read = nextRead();
  return { value: await lookup(), read };
};

/** `staleUnlessNotFound` for a lookup cached as a `ReadAnswer`. */
export const answerStaleUnlessNotFound =
  (staleTime: number) =>
  ({ state }: { state: { data?: ReadAnswer<unknown> } }): number =>
    state.data?.value === null ? 0 : staleTime;

/**
 * Whether a by-id lookup has nothing to show yet. A not-found answer cached
 * from an earlier visit waits, as an empty cache does, for this visit's read.
 */
export const lookupLoading = (
  query: Pick<
    UseQueryResult<unknown>,
    "data" | "isLoading" | "isFetching" | "isFetchedAfterMount"
  >,
): boolean =>
  query.isLoading ||
  (query.data === null && query.isFetching && !query.isFetchedAfterMount);

export const statsKey = "stats";

/** The start of the key of every page of one address's public calls. */
const publicCallRequestsOf = (by: string, address: string) => [
  "publicCallRequests",
  by,
  address,
];

export const queryKeyGenerator = {
  latestBlock: ["latestBlock"],
  latestBlocks: ["latestBlocks"],
  latestTableBlocks: ["latestTableBlocks"],
  latestTableBlocksByStatus: (status: string) => [
    "latestTableBlocks",
    "status",
    status,
  ],
  latestTableBlocksRange: (from: number, to: number) => [
    "latestTableBlocks",
    from,
    to,
  ],
  paginatedTableBlocks: (
    page: number,
    pageSize: number,
    status: string | undefined,
  ) => ["paginatedTableBlocks", page, pageSize, status],
  blockByHeight: (height: string) => ["blockByHeight", height],
  blockByRange: (min: number, max: number) => ["blockRange", min, max],
  blocksByNativeStatus: ["blocks", "by-native-status"],
  orphanedBlocks: ["blocks", "orphaned"],
  reorgs: ["reorgs"],
  checkpoint: (checkpointNumber: string) => ["checkpoint", checkpointNumber],
  firstCheckpointEpoch: ["firstCheckpointEpoch"],
  checkpoints: (from: string | undefined, limit: number) => [
    "checkpoints",
    from,
    limit,
  ],
  epoch: (epochNumber: string) => ["epoch", epochNumber],
  epochs: (from: string | undefined, limit: number) => ["epochs", from, limit],
  l2TipsHealth: ["l2TipsHealth"],

  latestTxEffects: ["latestTxEffects"],
  latestTableTxEffects: ["latestTableTxEffects"],
  txEffectByHash: (hash: string) => ["txEffectByHash", hash],
  txEffectsByBlockHeight: (height: string | number | bigint | undefined) => [
    "txEffectsByBlockHeight",
    height?.toString(),
  ],

  pendingTxs: ["pendingTxs"],
  pendingTxsByHash: (hash: string) => ["pendingTxs", hash],
  droppedTxByHash: (hash: string) => ["droppedTxByHash", hash],

  publicCallRequestsByTxHash: (hash: string) => [
    "publicCallRequests",
    "tx",
    hash,
  ],
  publicCallRequestsOf,
  publicCallRequests: (
    by: string,
    address: string,
    limit: number,
    offset: number,
  ) => [...publicCallRequestsOf(by, address), limit, offset],
  publicCallRequestsSummary: (by: string, address: string) => [
    statsKey,
    "publicCallRequestsSummary",
    by,
    address,
  ],

  l2ToL1MsgsByContract: (address: string) => [
    "l2ToL1Msgs",
    "contract",
    address,
  ],
  l2ToL1MsgsByRecipient: (address: string) => [
    "l2ToL1Msgs",
    "recipient",
    address,
  ],

  totalTxEffects: [statsKey, "totalTxEffects"],
  totalTxEffectsLast24h: [statsKey, "totalTxEffectsLast24h"],
  droppedTxsLast24h: [statsKey, "droppedTxsLast24h"],
  totalContracts: [statsKey, "totalContracts"],
  totalContractInstances: [statsKey, "totalContractInstances"],
  contractClassesSummary: [statsKey, "contractClassesSummary"],
  totalContractsLast24h: [statsKey, "totalContractsLast24h"],
  averageFees: [statsKey, "averageFees"],
  averageBlockTime: [statsKey, "averageBlockTime"],
  averageTxsPerBlock: [statsKey, "averageTxsPerBlock"],
  amountContractClassInstances: (classId: string) => [
    "amountOfInstances",
    classId,
  ],

  contractClass: ({
    classId,
    version,
    verifiedSourceOnly,
  }: {
    classId?: string;
    version?: string;
    verifiedSourceOnly?: boolean;
  }) => ["contractClass", classId, version, verifiedSourceOnly],
  contractClassPrivateFunctions: (classId: string) => [
    "contractClassPrivateFunctions",
    classId,
  ],
  contractClassUtilityFunctions: (classId: string) => [
    "contractClassUtilityFunctions",
    classId,
  ],
  latestContractClasses: ["latestContractClasses"],
  paginatedContractClasses: (offset: number, limit: number, filter: string) => [
    "latestContractClasses",
    offset,
    limit,
    filter,
  ],
  contractInstance: (address: string) => ["contractInstance", address],
  contractInstanceBalance: (address: string) => [
    "contractInstanceBalance",
    address,
  ],
  contractInstanceBalanceHistory: (address: string) => [
    "contractInstanceBalanceHistory",
    address,
  ],
  contractInstanceFpcRelationships: (address: string) => [
    "contractInstanceFpcRelationships",
    address,
  ],
  contractInstanceFpcTransactions: (address: string) => [
    "contractInstanceFpcTransactions",
    address,
  ],
  latestContractInstances: ["latestContractInstances"],
  contractInstancesWithAztecScanNotes: ["contractInstancesWithAztecScanNotes"],
  paginatedContractInstances: (
    offset: number,
    limit: number,
    filter: string,
  ) => ["latestContractInstances", offset, limit, filter],
  deployedContractInstances: (classId: string) => [
    "deployedContractInstances",
    classId,
  ],
  contractClassSource: (classId: string, version: string) => [
    "contractClassSource",
    classId,
    version,
  ],

  chainInfo: ["chainInfo"],
  chainErrors: ["chainErrors"],
  feeRecipients: ["feeRecipients"],
  l1ContractEvents: ["l1ContractEvents"],
  l1ContractEventsHourlyCounts: (hours: number) => [
    "l1ContractEvents",
    "hourlyCounts",
    hours,
  ],
  rpcNodes: ["rpcNodes"],
  l1L2Validators: ["l1L2Validators"],
  l1L2ValidatorTotals: ["l1L2ValidatorTotals"],
  l1L2Validator: (address: string) => ["l1L2Validator", address],
  l1L2ValidatorHistory: (address: string) => ["l1L2ValidatorHistory", address],
  l1L2ValidatorL1Events: (lowercaseAddress: string) => [
    "l1L2ValidatorL1Events",
    lowercaseAddress,
  ],
  l1L2ValidatorsLatestL1Events: (lowercaseAddresses: string[]) => [
    "l1L2ValidatorsLatestL1Events",
    ...lowercaseAddresses,
  ],
  paginatedValidators: (page: number, pageSize: number) => [
    "l1",
    "l2-validators",
    "paginated",
    page,
    pageSize,
  ],

  search: (query: string) => ["search", query],
  l1FeeJuicePortalDepositsByAddress: (address: string) => [
    "l1FeeJuicePortalDeposits",
    address,
  ],

  // Governance
  governanceProposals: (params?: {
    state?: string;
    offset?: number;
    limit?: number;
  }) => ["governance", "proposals", params],
  governanceProposal: (proposalId: string) => [
    "governance",
    "proposal",
    proposalId,
  ],
  governanceProposalVotes: (
    proposalId: string,
    params?: { support?: boolean; offset?: number; limit?: number },
  ) => ["governance", "proposal", "votes", proposalId, params],
  governanceProposalSignals: (
    proposalId: string,
    params?: { offset?: number; limit?: number },
  ) => ["governance", "proposal", "signals", proposalId, params],
  governanceSignals: (params?: {
    payloadAddress?: string;
    round?: number;
    signaler?: string;
    offset?: number;
    limit?: number;
  }) => ["governance", "signals", params],
  governanceConfigurations: (params?: {
    offset?: number;
    limit?: number;
  }) => ["governance", "configurations", params],
  governanceProposerHistory: (params?: {
    offset?: number;
    limit?: number;
  }) => ["governance", "proposerHistory", params],
};
