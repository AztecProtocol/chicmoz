import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import {
  type ChicmozL1L2Validator,
  chicmozL1L2ValidatorSchema,
} from "@chicmoz-pkg/types";
import {
  type Address,
  type ContractFunctionReturnType,
  type PublicClient,
} from "viem";
import { emit } from "../../events/index.js";
import { logger } from "../../logger.js";
import { summarizeError } from "../../utils/describe-error.js";
import { controllers as dbControllers } from "../../svcs/database/index.js";
import {
  getLatestFinalizedHeight,
  getPublicHttpBackupClient,
  getPublicHttpClient,
} from "./index.js";
import {
  ATTESTER_BATCH_DELAY_MS,
  BATCH_SIZE,
  ATTESTER_CIRCUIT_BREAKER_THRESHOLD,
  ATTESTER_CIRCUIT_BREAKER_TIMEOUT_MS,
  ATTESTER_INITIAL_BACKOFF_MS,
  ATTESTER_MAX_RETRIES,
} from "../../environment.js";

/**
 * One presigned deployment puts Multicall3 at this address on every chain,
 * and Aztec's L1 deployment deploys it where it is missing.
 */
export const MULTICALL3_ADDRESS: Address =
  "0xcA11bde05977b3631167028862bE2a173976CA11";

export type AttesterView = ContractFunctionReturnType<
  typeof RollupAbi,
  "view",
  "getAttesterView"
>;

let latestPublishedHeight = 0n;
let consecutiveFailures = 0;
let circuitBreakerOpenUntil = 0;
let multicall3Found = false;

/**
 * Publishes every active attester of the rollup at `latestHeight`, in index
 * order, once per height. Each batch of BATCH_SIZE attesters is two Multicall3
 * reads at that block: their addresses, then their views. With no attesters
 * nothing is read through Multicall3, and the empty set is published.
 */
export const queryStakingStateAndEmitUpdates = async ({
  rollupAddress,
  latestHeight,
}: {
  rollupAddress: Address;
  latestHeight: bigint;
}): Promise<void> => {
  if (latestHeight <= latestPublishedHeight) {
    logger.info(`Skipping - height ${latestHeight} already processed`);
    return;
  }

  // One time for every batch: the API dates the exits it infers with it and
  // compares it with stored history.
  const observedAt = Date.now();
  const attesterCount = await getAttesterCount(rollupAddress, latestHeight);
  logger.info(`Found ${attesterCount} active attesters`);

  const validators =
    attesterCount === 0
      ? []
      : await readValidators(
          rollupAddress,
          attesterCount,
          latestHeight,
          observedAt,
        );
  await emit.l1Validator({
    rollupAddress,
    observedAt,
    l1BlockNumber: latestHeight,
    validators,
  });
  latestPublishedHeight = latestHeight;
};

/** The attester snapshot at the finalized block, of the stored rollup alone. */
export const getAttestersView = async () => {
  const { rollupAddress } = await dbControllers.getL1Contracts();
  const latestHeight = await getLatestFinalizedHeight();
  return queryStakingStateAndEmitUpdates({
    rollupAddress: rollupAddress as Address,
    latestHeight,
  });
};

const getAttesterCount = async (
  rollupAddress: Address,
  blockNumber: bigint,
): Promise<number> => {
  const count = await getPublicHttpClient().readContract({
    address: rollupAddress,
    abi: RollupAbi,
    blockNumber,
    functionName: "getActiveAttesterCount",
  });
  return Number(count);
};

/**
 * Resolves once Multicall3 has code at `blockNumber`, on either client.
 * Without it the snapshot fails and is not published; the next sweep asks
 * again.
 */
const requireMulticall3 = async (blockNumber: bigint) => {
  if (multicall3Found) {
    return;
  }
  await onEitherClient(async (client) => {
    const code = await client.getCode({
      address: MULTICALL3_ADDRESS,
      blockNumber,
    });
    // viem reads "0x" as no code; some nodes answer "0x0".
    if (code === undefined || /^0x0*$/.test(code)) {
      throw new Error(
        `Multicall3 has no code at ${MULTICALL3_ADDRESS} in L1 block ${blockNumber}: the attester snapshot reads through it`,
      );
    }
  });
  multicall3Found = true;
};

const checkBatchSize = () => {
  if (!Number.isInteger(BATCH_SIZE) || BATCH_SIZE <= 0) {
    throw new Error(`ATTESTER_BATCH_SIZE must be positive, got ${BATCH_SIZE}`);
  }
};

const readValidators = async (
  rollupAddress: Address,
  totalCount: number,
  blockNumber: bigint,
  observedAt: number,
): Promise<ChicmozL1L2Validator[]> => {
  checkBatchSize();
  await requireMulticall3(blockNumber);

  const validators: ChicmozL1L2Validator[] = [];
  const startTime = Date.now();
  logger.info(
    `🔍 Starting: ${totalCount} attesters in ${Math.ceil(totalCount / BATCH_SIZE)} batches (${ATTESTER_BATCH_DELAY_MS}ms delays)`,
  );
  for (let batchStart = 0; batchStart < totalCount; batchStart += BATCH_SIZE) {
    await sleep(ATTESTER_BATCH_DELAY_MS);
    const indexes = Array.from(
      { length: Math.min(BATCH_SIZE, totalCount - batchStart) },
      (_, i) => BigInt(batchStart + i),
    );
    validators.push(
      ...(await withBatchRetry(batchStart, () =>
        readBatch(rollupAddress, indexes, blockNumber, observedAt),
      )),
    );
  }
  logger.info(
    `🔍 Completed: ${validators.length}/${totalCount} attesters in ${Math.round((Date.now() - startTime) / 1000)}s`,
  );
  return validators;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** `read` on the L1 client, then on the backup client when one is set. */
const onEitherClient = async <T>(
  read: (client: PublicClient) => Promise<T>,
): Promise<T> => {
  try {
    return await read(getPublicHttpClient());
  } catch (error) {
    const backup = getPublicHttpBackupClient();
    if (!backup) {
      throw error;
    }
    logger.warn(
      `Attester read failed, retrying with the backup client: ${summarizeError(error)}`,
    );
    return read(backup);
  }
};

/** Any failed read fails the whole multicall. */
const multicallAt = (blockNumber: bigint) =>
  ({
    allowFailure: false,
    // One aggregate3 call per batch, whatever its calldata size.
    batchSize: 0,
    blockNumber,
    multicallAddress: MULTICALL3_ADDRESS,
  }) as const;

const viewsOf = (
  rollupAddress: Address,
  attesters: readonly Address[],
  blockNumber: bigint,
): Promise<AttesterView[]> =>
  onEitherClient((client) =>
    client.multicall({
      ...multicallAt(blockNumber),
      contracts: attesters.map(
        (attester) =>
          ({
            address: rollupAddress,
            abi: RollupAbi,
            functionName: "getAttesterView",
            args: [attester],
          }) as const,
      ),
    }),
  );

/** A failed read fails the batch. */
const readBatch = async (
  rollupAddress: Address,
  indexes: bigint[],
  blockNumber: bigint,
  observedAt: number,
): Promise<ChicmozL1L2Validator[]> => {
  const attesters = await onEitherClient((client) =>
    client.multicall({
      ...multicallAt(blockNumber),
      contracts: indexes.map(
        (index) =>
          ({
            address: rollupAddress,
            abi: RollupAbi,
            functionName: "getAttesterAtIndex",
            args: [index],
          }) as const,
      ),
    }),
  );
  const views = await viewsOf(rollupAddress, attesters, blockNumber);
  return attesters.map((attester, i) =>
    toValidator(rollupAddress, attester, views[i], observedAt),
  );
};

// The finalized pass delivers its streams in parallel; their reads take
// turns. The tail never rejects, so a failed read does not fail the next.
let viewReads: Promise<unknown> = Promise.resolve();

/**
 * Each attester's view on the rollup at `blockNumber`, in order, one
 * Multicall3 read per ATTESTER_BATCH_SIZE attesters, with no retry: the
 * caller's next pass is the retry. Shares no state with the snapshot.
 */
export const readAttesterViews = (
  rollupAddress: Address,
  attesters: readonly Address[],
  blockNumber: bigint,
): Promise<AttesterView[]> => {
  const read = viewReads.then(async () => {
    checkBatchSize();
    const views: AttesterView[] = [];
    for (let start = 0; start < attesters.length; start += BATCH_SIZE) {
      views.push(
        ...(await viewsOf(
          rollupAddress,
          attesters.slice(start, start + BATCH_SIZE),
          blockNumber,
        )),
      );
    }
    return views;
  });
  viewReads = read.catch(() => undefined);
  return read;
};

const toValidator = (
  rollupAddress: Address,
  attester: Address,
  view: AttesterView,
  observedAt: number,
): ChicmozL1L2Validator =>
  chicmozL1L2ValidatorSchema.parse({
    rollupAddress,
    attester,
    stake: view.effectiveBalance,
    withdrawer: view.config.withdrawer,
    proposer: view.config.withdrawer,
    status: view.status,
    firstSeenAt: observedAt,
    latestSeenChangeAt: observedAt,
  });

const isCircuitBreakerOpen = (): boolean => {
  return Date.now() < circuitBreakerOpenUntil;
};

const openCircuitBreaker = (): void => {
  circuitBreakerOpenUntil = Date.now() + ATTESTER_CIRCUIT_BREAKER_TIMEOUT_MS;
  logger.warn(
    `Circuit breaker opened for ${ATTESTER_CIRCUIT_BREAKER_TIMEOUT_MS}ms after ${consecutiveFailures} consecutive failures`,
  );
};

const resetCircuitBreaker = (): void => {
  consecutiveFailures = 0;
  circuitBreakerOpenUntil = 0;
};

const withBatchRetry = async <T>(
  batchStart: number,
  read: () => Promise<T>,
): Promise<T> => {
  if (isCircuitBreakerOpen()) {
    throw new Error(
      `Circuit breaker is open, cannot safely publish attester snapshot for batch ${batchStart}`,
    );
  }

  let lastError: unknown;

  for (let attempt = 1; attempt <= ATTESTER_MAX_RETRIES; attempt++) {
    try {
      const result = await read();
      resetCircuitBreaker();
      return result;
    } catch (error) {
      lastError = error;
      if (attempt === ATTESTER_MAX_RETRIES) {
        break;
      }

      const backoffDelay =
        ATTESTER_INITIAL_BACKOFF_MS * Math.pow(2, attempt - 1);
      logger.warn(
        `Batch attempt ${attempt}/${ATTESTER_MAX_RETRIES} failed, retrying in ${backoffDelay}ms: ${summarizeError(error)}`,
      );
      await sleep(backoffDelay);
    }
  }

  consecutiveFailures++;
  if (consecutiveFailures >= ATTESTER_CIRCUIT_BREAKER_THRESHOLD) {
    openCircuitBreaker();
  }

  throw new Error(
    `All ${ATTESTER_MAX_RETRIES} attempts failed for batch ${batchStart}: ${summarizeError(lastError)}`,
  );
};
