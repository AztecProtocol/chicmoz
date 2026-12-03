import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import { L2NetworkId, getL1NetworkId } from "@chicmoz-pkg/types";
import { backOff } from "exponential-backoff";
import {
  BaseError,
  BlockNotFoundError,
  type Hash,
  HttpRequestError,
  InternalRpcError,
  LimitExceededRpcError,
  MethodNotSupportedRpcError,
  PublicClient,
  RpcRequestError,
  TimeoutError,
  createPublicClient,
  defineChain,
  http,
  maxInt256,
} from "viem";
import { z } from "zod";
import { foundry, mainnet, sepolia } from "viem/chains";
import {
  ETHEREUM_ALCHEMY_HTTP_URL,
  ETHEREUM_HTTP_RPC_HEADERS,
  ETHEREUM_HTTP_RPC_URL,
  ETHEREUM_WS_RPC_URL,
  L2_NETWORK_ID,
} from "../../environment.js";
import { logger } from "../../logger.js";
import { summarizeError } from "../../utils/describe-error.js";
import {
  isRedactable,
  setRedactedEndpoints,
  setRedactedSecrets,
} from "../../utils/redact-url.js";
import { getL1Contracts } from "../contracts/index.js";
import { getCachedBlockTimestamp } from "./cached-block-timestamps.js";
import { withRedactedErrors } from "./redacting-transport.js";
import { createWebSocketClient } from "./web-socket-client.js";
export { startContractWatchers as watchContractsEvents } from "../contracts/index.js";

let publicWsClient: PublicClient | undefined = undefined;
let publicHttpClient: PublicClient | undefined = undefined;
let publicHttpBackupClient: PublicClient | undefined = undefined;

export const getPublicWsClient = () => {
  if (!publicWsClient) {
    throw new Error("Client not initialized");
  }
  return publicWsClient;
};

export const getPublicHttpClient = () => {
  if (!publicHttpClient) {
    throw new Error("Client not initialized");
  }
  return publicHttpClient;
};

export const getPublicHttpBackupClient = () => publicHttpBackupClient;

export const initClient = () => {
  setRedactedEndpoints([
    ETHEREUM_HTTP_RPC_URL,
    ETHEREUM_WS_RPC_URL,
    ETHEREUM_ALCHEMY_HTTP_URL,
  ]);
  const headerValues = Object.values(ETHEREUM_HTTP_RPC_HEADERS ?? {});
  setRedactedSecrets(headerValues);
  // A count only: a header name is not redacted and may hold a value.
  const unredacted = headerValues.filter((value) => !isRedactable(value));
  if (unredacted.length > 0) {
    logger.warn(
      `ETHEREUM_HTTP_RPC_HEADERS: ${unredacted.length === 1 ? "1 header value is" : `${unredacted.length} header values are`} under 9 characters and not redacted from logs`,
    );
  }
  if (
    ETHEREUM_HTTP_RPC_HEADERS &&
    !ETHEREUM_HTTP_RPC_URL.toLowerCase().startsWith("https://")
  ) {
    logger.warn(
      "ETHEREUM_HTTP_RPC_HEADERS are sent unencrypted: ETHEREUM_HTTP_RPC_URL is not an https URL",
    );
  }
  let chainConf;
  switch (getL1NetworkId(L2_NETWORK_ID)) {
    case "ETH_MAINNET":
      chainConf = mainnet;
      break;
    case "ETH_SEPOLIA":
      chainConf = sepolia;
      break;
    default:
      chainConf = foundry;
  }
  const chain = defineChain({
    ...chainConf,
    rpcUrls: {
      default: {
        http: [ETHEREUM_HTTP_RPC_URL],
        webSocket: [ETHEREUM_WS_RPC_URL],
      },
    },
  });
  publicWsClient = createWebSocketClient({
    chain,
    url: ETHEREUM_WS_RPC_URL,
  }).client;
  publicHttpClient = createPublicClient({
    chain,
    // No off-chain lookups: this service resolves no names, and viem makes
    // such a fetch outside the transport's timeout.
    ccipRead: false,
    transport: withRedactedErrors(
      http(undefined, {
        // A followed redirect would carry the headers to the origin it names.
        fetchOptions: ETHEREUM_HTTP_RPC_HEADERS && {
          headers: ETHEREUM_HTTP_RPC_HEADERS,
          redirect: "error",
        },
      }),
    ),
  });
  if (ETHEREUM_ALCHEMY_HTTP_URL) {
    publicHttpBackupClient = createPublicClient({
      chain,
      ccipRead: false,
      transport: withRedactedErrors(http(ETHEREUM_ALCHEMY_HTTP_URL)),
    });
  }
};

export const getLatestFinalizedHeight = async () => {
  const block = await getPublicHttpClient().getBlock({
    blockTag: "finalized",
  });
  //const latest = await getPublicHttpClient().getBlockNumber();
  //logger.info(`Two blocks: latest=${latest}, finalized=${block.number}`);
  return block.number;
};

// Twelve hex digits at most, so the number is exact.
const hexQuantitySchema = z
  .string()
  .regex(/^0x[\da-f]{1,12}$/i)
  .transform((hex) => Number.parseInt(hex, 16));

// Block 1 of Ethereum mainnet, 2015-07-30 15:26:28 UTC; genesis is dated 0.
const FIRST_BLOCK_SECONDS = 1_438_269_988;
// Allows for a listener clock behind the chain's.
const MAX_SECONDS_AHEAD_OF_CLOCK = 15 * 60;

const isPlausibleBlockSeconds = (seconds: number) =>
  seconds >= FIRST_BLOCK_SECONDS &&
  seconds <= Date.now() / 1_000 + MAX_SECONDS_AHEAD_OF_CLOCK;

// Current nodes put the block's timestamp in seconds on every log; viem passes
// the field through untyped and unparsed.
const logBlockTimestampSchema = z.object({
  blockTimestamp: hexQuantitySchema.refine(isPlausibleBlockSeconds),
});

const secondsToMs = (seconds: number) => seconds * 1_000;

// The largest time a Date can hold.
const MAX_DATE_MS = 8_640_000_000_000_000;

// Any representable date, however far from the clock: a local chain may have
// moved its time.
const isRepresentableBlockSeconds = (seconds: number) =>
  Number.isSafeInteger(secondsToMs(seconds)) &&
  secondsToMs(seconds) <= MAX_DATE_MS;

const blockByHashSchema = z
  .object({ timestamp: hexQuantitySchema.refine(isRepresentableBlockSeconds) })
  .nullable();

// The statuses viem's own retry retries.
const RETRIED_HTTP_STATUSES = new Set([403, 408, 413, 429, 500, 502, 503, 504]);

// Retried: a null block, a server error (-32000 to -32099) other than method
// not supported (-32004) and limit exceeded (-32005), an internal error, a
// timeout, and the HTTP failures viem's own retry retries. A node behind a
// balancer that has not imported the block yet answers with one of the first
// three.
const isRetriedBlockReadError = (error: unknown) => {
  if (error instanceof BlockNotFoundError || error instanceof TimeoutError) {
    return true;
  }
  if (error instanceof HttpRequestError) {
    return (
      error.status === undefined || RETRIED_HTTP_STATUSES.has(error.status)
    );
  }
  const answer =
    error instanceof BaseError
      ? error.walk((cause) => cause instanceof RpcRequestError)
      : null;
  if (!(answer instanceof RpcRequestError)) {
    return false;
  }
  return (
    answer.code === InternalRpcError.code ||
    (answer.code <= -32_000 &&
      answer.code >= -32_099 &&
      answer.code !== MethodNotSupportedRpcError.code &&
      answer.code !== LimitExceededRpcError.code)
  );
};

// The only retry layer: viem's is off for the read. At most 4 requests, 1, 2
// and 4 s apart, and none starts more than 20 s after the first; with viem's
// 10 s HTTP timeout a read gives up within 30 s.
const LOGGED_BLOCK_READ_ATTEMPTS = 4;
const LOGGED_BLOCK_FIRST_RETRY_DELAY_MS = 1_000;
const LOGGED_BLOCK_READ_BUDGET_MS = 20_000;

const readBlockSecondsOnce = async (blockHash: Hash) => {
  const block = blockByHashSchema.parse(
    await getPublicHttpClient().request(
      { method: "eth_getBlockByHash", params: [blockHash, false] },
      { retryCount: 0 },
    ),
  );
  if (block === null) {
    throw new BlockNotFoundError({ blockHash });
  }
  return block.timestamp;
};

const readLoggedBlockSeconds = (
  blockHash: Hash,
  blockNumber: bigint | null,
) => {
  const firstAttemptAt = Date.now();
  return backOff(() => readBlockSecondsOnce(blockHash), {
    numOfAttempts: LOGGED_BLOCK_READ_ATTEMPTS,
    startingDelay: LOGGED_BLOCK_FIRST_RETRY_DELAY_MS,
    retry: (error: unknown, attempt: number) => {
      // exponential-backoff waits startingDelay * 2^(attempt - 1) before the next.
      const nextAttemptAt =
        Date.now() + LOGGED_BLOCK_FIRST_RETRY_DELAY_MS * 2 ** (attempt - 1);
      if (
        attempt >= LOGGED_BLOCK_READ_ATTEMPTS ||
        nextAttemptAt - firstAttemptAt > LOGGED_BLOCK_READ_BUDGET_MS ||
        !isRetriedBlockReadError(error)
      ) {
        return false;
      }
      logger.warn(
        `L1 block ${blockNumber} ${blockHash} read ${attempt} of ${LOGGED_BLOCK_READ_ATTEMPTS} failed, retrying: ${summarizeError(error)}`,
      );
      return true;
    },
  });
};

/**
 * Timestamp in ms of the block a log names, or null for a log without a block:
 * the log's own `blockTimestamp` when the node supplied a plausible one,
 * otherwise read by the block's hash, so a reorg cannot substitute another
 * block's. Rejects with the read's error once the read gives up.
 */
export const getBlockTimestamp = async (log: {
  blockHash: Hash | null;
  blockNumber: bigint | null;
}) => {
  const { blockHash, blockNumber } = log;
  if (blockHash === null) {
    return null;
  }
  const fromLog = logBlockTimestampSchema.safeParse(log);
  if (fromLog.success) {
    return secondsToMs(fromLog.data.blockTimestamp);
  }
  return getCachedBlockTimestamp(blockHash, () =>
    readLoggedBlockSeconds(blockHash, blockNumber).then(secondsToMs),
  );
};

export const getEarliestRollupBlockNumber = async () => {
  const l1Contracts = await getL1Contracts();
  if (!l1Contracts) {
    throw new Error("Contracts not initialized");
  }
  const cacheKey = `${L2_NETWORK_ID}:${l1Contracts.rollup.address.toLowerCase()}`;
  const cached = earliestRollupBlockNumberCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const discovered = discoverEarliestRollupBlockNumber(
    l1Contracts.rollup.address,
  ).catch((error) => {
    earliestRollupBlockNumberCache.delete(cacheKey);
    throw error;
  });
  earliestRollupBlockNumberCache.set(cacheKey, discovered);
  return discovered;
};

const earliestRollupBlockNumberCache = new Map<string, Promise<bigint>>();

const discoverEarliestRollupBlockNumber = async (
  rollupAddress: `0x${string}`,
) => {
  const hardcodedValue = hardcodedRollupGenesisBlocks(
    rollupAddress,
    L2_NETWORK_ID,
  );
  if (hardcodedValue > 0n) {
    return hardcodedValue;
  }

  let end = await getLatestFinalizedHeight();
  let start = 0n;
  logger.info(`Searching for tips time between blocks ${start} and ${end}`);
  let foundRollupBlockNumber = maxInt256;
  while (start < end) {
    const blockNbr = (start + end) / 2n;
    try {
      await getPublicHttpClient().readContract({
        address: rollupAddress,
        abi: RollupAbi,
        functionName: "getTips",
        blockNumber: BigInt(blockNbr),
      });
      foundRollupBlockNumber = BigInt(blockNbr);
      end = BigInt(blockNbr);
    } catch (e) {
      if (isPreDeployReadError(e)) {
        start = BigInt(blockNbr) + 1n;
      } else {
        throw e;
      }
    }
  }
  if (foundRollupBlockNumber === maxInt256) {
    logger.info(
      `No proven block number found, using hardcoded value ${hardcodedValue}`,
    );
    return hardcodedValue;
  } else {
    const betterSafeThanSorry = 100n;
    return start > betterSafeThanSorry ? start - betterSafeThanSorry : 0n;
  }
};

const isPreDeployReadError = (error: unknown) => {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.message.includes("Missing or invalid parameters") ||
    error.message.includes("returned no data") ||
    error.message.includes("could not decode result data") ||
    error.message.includes("ContractFunctionExecutionError")
  );
};

const hardcodedRollupGenesisBlocks = (
  rollupAddress: `0x${string}`,
  networkId: L2NetworkId,
): bigint => {
  // NOTE: these values are manually looked up from etherscan
  logger.info(
    `Hardcoded rollup genesis block for ${rollupAddress} on ${networkId}`,
  );
  if (
    networkId === "TESTNET"
  ) {
    switch (rollupAddress.toLowerCase()) {
      case "0xebd99ff0ff6677205509ae73f93d0ca52ac85d67":
        return 8125387n;
      case "0xf6d0d42ace06829becb78c74f49879528fc632c1":
        return 10391387n;
      case "0x8c2fb2a68a3d362ab1de99e06f83f8903160bbd9":
        return 11785332n;
      case "0x1f435a7f2da358caf887a470faeee7d5d5f4efba":
        return 11969225n;
      default:
        return 8125387n; // NOTE: probably it will never be a lower block than this on sepolia
    }
  } else if (
    networkId === "DEVNET"
  ) {
    switch (rollupAddress.toLowerCase()) {
      case "0xcd1a7be18501092f3ba8d80ce5629501ba178de0":
        return 10286799n;
      default:
        return 10286799n; // NOTE: probably it will never be a lower block than this on foundry
    }
  } else if (
    networkId === "MAINNET"
  ) {
    switch (rollupAddress.toLowerCase()) {
      case "0xae2001f7e21d5ecabf6234e9fdd1e76f50f74962":
        return 24586322n;
      case "0xe37a2663cc9c119ba41572c40fab0bbb23a5402f":
        return 26160102n;
      default:
        return 24586322n; // NOTE: probably it will never be a lower block than this on mainnet
    }
  }
  // Fallback for unknown networks
  return 0n;
};
