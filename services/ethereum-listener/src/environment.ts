import { type L2NetworkId, l2NetworkIdSchema } from "@chicmoz-pkg/types";
import { parseRpcHeaders } from "./utils/rpc-headers.js";

export const BLOCK_POLL_INTERVAL_MS =
  Number(process.env.BLOCK_POLL_INTERVAL_MS) || 5000;
export const LISTEN_FOR_BLOCKS = process.env.LISTEN_FOR_BLOCKS === "true";
export const LISTENER_DISABLED = process.env.LISTENER_DISABLED === "true";

// The message names the variable and the rule only: a URL may carry a key.
const refuse = (variable: string, rule: string): never => {
  throw new Error(`${variable} is refused: ${rule}`);
};

const httpUrl = (variable: string, raw: string) => {
  let protocol: string | undefined;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    protocol = undefined;
  }
  return protocol === "http:" || protocol === "https:"
    ? raw
    : refuse(variable, "not an http or https URL");
};

export const ETHEREUM_HTTP_RPC_URL = httpUrl(
  "ETHEREUM_HTTP_RPC_URL",
  process.env.ETHEREUM_HTTP_RPC_URL ?? "http://anvil-ethereum-node:8545",
);
/** Set for a WebSocket client this service no longer has; it is not read. */
export const ETHEREUM_WS_RPC_URL_IS_SET = Boolean(
  process.env.ETHEREUM_WS_RPC_URL,
);
export const ETHEREUM_HTTP_RPC_HEADERS = parseRpcHeaders(
  process.env.ETHEREUM_HTTP_RPC_HEADERS,
);

const MIN_L1_LIVE_POLL_INTERVAL_MS = 1_000;
// Well inside a timer's limit: Node runs a longer timeout after 1 ms.
const MAX_L1_LIVE_POLL_INTERVAL_MS = 600_000;

const pollIntervalMs = (raw: string | undefined) => {
  if (raw === undefined || raw === "") {
    return 12_000;
  }
  const ms = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(ms) &&
    ms >= MIN_L1_LIVE_POLL_INTERVAL_MS &&
    ms <= MAX_L1_LIVE_POLL_INTERVAL_MS
    ? ms
    : refuse(
        "L1_LIVE_POLL_INTERVAL_MS",
        `not an integer number of milliseconds from ${MIN_L1_LIVE_POLL_INTERVAL_MS} to ${MAX_L1_LIVE_POLL_INTERVAL_MS}`,
      );
};

/** Time between two polls of the live L1 event loop once it has caught up. */
export const L1_LIVE_POLL_INTERVAL_MS = pollIntervalMs(
  process.env.L1_LIVE_POLL_INTERVAL_MS,
);

export const ETHEREUM_ALCHEMY_HTTP_URL = process.env.ETHEREUM_ALCHEMY_HTTP_URL
  ? httpUrl("ETHEREUM_ALCHEMY_HTTP_URL", process.env.ETHEREUM_ALCHEMY_HTTP_URL)
  : undefined;

export const L2_NETWORK_ID: L2NetworkId = l2NetworkIdSchema.parse(
  process.env.L2_NETWORK_ID,
);

export const ATTESTER_POLL_INTERVAL_MS = parseInt(
  process.env.ATTESTER_POLL_INTERVAL_MS ?? String(15 * 60 * 1000),
  10,
);
/** Attesters per batch: two Multicall3 reads, of their addresses and their views. */
export const BATCH_SIZE = parseInt(
  process.env.ATTESTER_BATCH_SIZE ?? "250",
  10,
);
export const ATTESTER_BATCH_DELAY_MS = parseInt(
  process.env.ATTESTER_BATCH_DELAY_MS ?? "300",
  10,
);
export const ATTESTER_MAX_RETRIES = parseInt(
  process.env.ATTESTER_MAX_RETRIES ?? "3",
  10,
);
export const ATTESTER_INITIAL_BACKOFF_MS = parseInt(
  process.env.ATTESTER_INITIAL_BACKOFF_MS ?? "1000",
  10,
);
export const ATTESTER_CIRCUIT_BREAKER_THRESHOLD = parseInt(
  process.env.ATTESTER_CIRCUIT_BREAKER_THRESHOLD ?? "5",
  10,
);
export const ATTESTER_CIRCUIT_BREAKER_TIMEOUT_MS = parseInt(
  process.env.ATTESTER_CIRCUIT_BREAKER_TIMEOUT_MS ?? "30000",
  10,
);
export const BLOCK_TIMESTAMP_CACHE_MAX_ENTRIES = parseInt(
  process.env.BLOCK_TIMESTAMP_CACHE_MAX_ENTRIES ?? "5000",
  10,
);
export const GENERIC_EVENT_DEDUP_MAX_ENTRIES = parseInt(
  process.env.GENERIC_EVENT_DEDUP_MAX_ENTRIES ?? "20000",
  10,
);

export const L1_GOVERNANCE_URI_REQUEST_MAX_AGE_MS = parseInt(
  process.env.L1_GOVERNANCE_URI_REQUEST_MAX_AGE_MS ?? String(60 * 60 * 1000),
  10,
);
export const L1_GOVERNANCE_URI_REQUEST_MAX_PROPOSALS = parseInt(
  process.env.L1_GOVERNANCE_URI_REQUEST_MAX_PROPOSALS ?? "25",
  10,
);
export const L1_GOVERNANCE_URI_REQUEST_QUEUE_MIN_TIME_MS = parseInt(
  process.env.L1_GOVERNANCE_URI_REQUEST_QUEUE_MIN_TIME_MS ?? "250",
  10,
);
export const L1_GOVERNANCE_URI_REQUEST_QUEUE_HIGH_WATER = parseInt(
  process.env.L1_GOVERNANCE_URI_REQUEST_QUEUE_HIGH_WATER ?? "10",
  10,
);
