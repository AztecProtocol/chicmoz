import { CHAIN_WALK_BOUND } from "@chicmoz-pkg/message-registry";
import {
  l2NetworkIdSchema,
  rpcNodePoolSchema,
  type L2NetworkId,
} from "@chicmoz-pkg/types";
import { MAX_RPC_BLOCKS_LEN } from "@aztec-labs/stdlib/interfaces/api-limit";
import { z } from "zod";

/**
 * Reads a boolean env var as exactly "true" or "false"; unset or empty means
 * the default. Not z.coerce.boolean(), which reads the string "false" as true.
 */
export const parseBooleanEnv = (
  value: string | undefined,
  defaultValue: boolean,
): boolean =>
  value === undefined || value === ""
    ? defaultValue
    : z.enum(["true", "false"]).parse(value) === "true";

export const BLOCK_POLL_INTERVAL_MS = z.coerce
  .number()
  .default(3000)
  .parse(process.env.BLOCK_POLL_INTERVAL_MS);
export const TX_POLL_INTERVAL_MS = z.coerce
  .number()
  .default(4000) // NOTE: https://github.com/aztec-scan/chicmoz/issues/430#issuecomment-2841287541
  .parse(process.env.TX_POLL_INTERVAL_MS);
export const CHAIN_INFO_POLL_INTERVAL_MS = z.coerce
  .number()
  .default(30000)
  .parse(process.env.CHAIN_INFO_POLL_INTERVAL_MS);
export const L2_TIPS_HEARTBEAT_INTERVAL_MS = z.coerce
  .number()
  .default(60000)
  .parse(process.env.L2_TIPS_HEARTBEAT_INTERVAL_MS);
export const MAX_BATCH_SIZE_FETCH_MISSED_BLOCKS = z.coerce
  .number()
  .default(50)
  .parse(process.env.MAX_BATCH_SIZE_FETCH_MISSED_BLOCKS);
export const AZTEC_DISABLE_LISTEN_FOR_PROPOSED_BLOCKS =
  process.env.AZTEC_DISABLE_LISTEN_FOR_PROPOSED_BLOCKS === "true";
export const AZTEC_DISABLE_LISTEN_FOR_PROVEN_BLOCKS =
  process.env.AZTEC_DISABLE_LISTEN_FOR_PROVEN_BLOCKS === "true";
export const AZTEC_LISTEN_FOR_PENDING_TXS = parseBooleanEnv(
  process.env.AZTEC_LISTEN_FOR_PENDING_TXS,
  true,
);
export const AZTEC_LISTEN_FOR_CHAIN_INFO = parseBooleanEnv(
  process.env.AZTEC_LISTEN_FOR_CHAIN_INFO,
  true,
);
export const AZTEC_LISTEN_FOR_L2_TIPS = parseBooleanEnv(
  process.env.AZTEC_LISTEN_FOR_L2_TIPS,
  true,
);
export const AZTEC_DISABLED = parseBooleanEnv(
  process.env.AZTEC_DISABLED,
  false,
);

export const parseFullSweepCatchupEnabled = (env: {
  AZTEC_ENABLE_FULL_SWEEP_CATCHUP: string | undefined;
}) => {
  return parseBooleanEnv(env.AZTEC_ENABLE_FULL_SWEEP_CATCHUP, false);
};
export const AZTEC_ENABLE_FULL_SWEEP_CATCHUP = parseFullSweepCatchupEnabled({
  AZTEC_ENABLE_FULL_SWEEP_CATCHUP:
    process.env.AZTEC_ENABLE_FULL_SWEEP_CATCHUP,
});
export const AZTEC_MAX_PRUNE_DEPTH = z.coerce
  .number()
  .int()
  .positive()
  .max(CHAIN_WALK_BOUND)
  .default(CHAIN_WALK_BOUND)
  .parse(process.env.AZTEC_MAX_PRUNE_DEPTH);
export const AZTEC_STREAM_STALL_ALERT_MS = z.coerce
  .number()
  .int()
  .positive()
  .default(300_000)
  .parse(process.env.AZTEC_STREAM_STALL_ALERT_MS);
export const AZTEC_NODE_PROBE_TIMEOUT_MS = z.coerce
  .number()
  .int()
  .positive()
  .default(2_000)
  .parse(process.env.AZTEC_NODE_PROBE_TIMEOUT_MS);
export const AZTEC_BLOCK_STREAM_BATCH_SIZE = z.coerce
  .number()
  .int()
  .positive()
  .max(MAX_RPC_BLOCKS_LEN)
  .default(10)
  .parse(process.env.AZTEC_BLOCK_STREAM_BATCH_SIZE);
/** The most proven blocks one pass runs the fee-juice balance work on. */
export const AZTEC_PROVEN_BLOCKS_PER_PASS = z.coerce
  .number()
  .int()
  .positive()
  .default(200)
  .parse(process.env.AZTEC_PROVEN_BLOCKS_PER_PASS);
export const L2_BLOCK_RANGE_REQUEST_MAX_RANGES = z.coerce
  .number()
  .int()
  .positive()
  .default(10)
  .parse(process.env.L2_BLOCK_RANGE_REQUEST_MAX_RANGES);
export const L2_BLOCK_RANGE_REQUEST_MAX_BLOCKS = z.coerce
  .number()
  .int()
  .positive()
  .default(200)
  .parse(process.env.L2_BLOCK_RANGE_REQUEST_MAX_BLOCKS);
export const L2_BLOCK_RANGE_REQUEST_MAX_AGE_MS = z.coerce
  .number()
  .positive()
  .default(60 * 60 * 1000)
  .parse(process.env.L2_BLOCK_RANGE_REQUEST_MAX_AGE_MS);
export const L2_BLOCK_RANGE_REQUEST_MAX_WIDTH = z.coerce
  .number()
  .int()
  .positive()
  .default(250)
  .parse(process.env.L2_BLOCK_RANGE_REQUEST_MAX_WIDTH);
export const L2_BLOCK_RANGE_REQUEST_QUEUE_MIN_TIME_MS = z.coerce
  .number()
  .nonnegative()
  .default(250)
  .parse(process.env.L2_BLOCK_RANGE_REQUEST_QUEUE_MIN_TIME_MS);
export const L2_BLOCK_RANGE_REQUEST_QUEUE_HIGH_WATER = z.coerce
  .number()
  .int()
  .positive()
  .default(5)
  .parse(process.env.L2_BLOCK_RANGE_REQUEST_QUEUE_HIGH_WATER);

export const DROPPED_TX_VERIFICATION_INTERVAL_MS = z.coerce
  .number()
  .default(1000 * 60 * 60 * 5) // 5 minutes
  .parse(process.env.DROPPED_TX_VERIFICATION_INTERVAL_MS);
export const DROPPED_TX_AGE_THRESHOLD_MS = z.coerce
  .number()
  .default(1000 * 60 * 60 * 5) // 5 minutes
  .parse(process.env.DROPPED_TX_AGE_THRESHOLD_MS);
export const DROPPED_TX_BLOCK_LOOKBACK = z.coerce
  .number()
  .default(10)
  .parse(process.env.DROPPED_TX_BLOCK_LOOKBACK);
export const MEMPOOL_SYNC_GRACE_PERIOD_MS = z.coerce
  .number()
  .default(30_000) // 30 seconds
  .parse(process.env.MEMPOOL_SYNC_GRACE_PERIOD_MS);

export const L2_NETWORK_ID: L2NetworkId = l2NetworkIdSchema.parse(
  process.env.L2_NETWORK_ID,
);

/**
 * The scheme, host and port of a node's URL: the part that says which node it
 * is. The node's events carry this and nothing else of the URL.
 */
export const nodeOrigin = (url: string) => {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}`;
  } catch {
    return "<url>";
  }
};

export const AZTEC_RPC_URLS = rpcNodePoolSchema.parse(
  process.env.AZTEC_RPC_URLS,
);
// A pool URL can carry a key in its userinfo, path or query.
const printedUrl = (url: string) => {
  try {
    const { protocol, host, pathname, search } = new URL(url);
    const more = pathname.length > 1 || search !== "" ? "/…" : "";
    return `${protocol}//${host}${more}`;
  } catch {
    return "(not a URL)";
  }
};
const printPool = () => {
  let finalString = "\n";
  AZTEC_RPC_URLS.forEach(
    (node) =>
      (finalString = `${finalString}  Name: ${node.name}\n  URL: ${printedUrl(node.url)}\n\n`),
  );
  return finalString.trim();
};

export const getConfigStr = () => `POLLER
AZTEC_DISABLED:                                            ${AZTEC_DISABLED ? "✅" : "❌"
  }
L2_NETWORK_ID:                                             ${L2_NETWORK_ID}
AZTEC_RPC_URL_POOL:                                        ${printPool()}
=======================
AZTEC_DISABLE_LISTEN_FOR_PROPOSED_BLOCKS:                  ${AZTEC_DISABLE_LISTEN_FOR_PROPOSED_BLOCKS ? "✅" : "❌"
  }
AZTEC_DISABLE_LISTEN_FOR_PROVEN_BLOCKS:                    ${AZTEC_DISABLE_LISTEN_FOR_PROVEN_BLOCKS ? "✅" : "❌"
  }
AZTEC_LISTEN_FOR_PENDING_TXS:                              ${AZTEC_LISTEN_FOR_PENDING_TXS ? "✅" : "❌"
  }
TX_POLL_INTERVAL_MS:                                       ${TX_POLL_INTERVAL_MS / 1000
  }s
DROPPED_TX_VERIFICATION_INTERVAL_MS:                      ${DROPPED_TX_VERIFICATION_INTERVAL_MS / 1000
  }s
DROPPED_TX_AGE_THRESHOLD_MS:                              ${DROPPED_TX_AGE_THRESHOLD_MS / 1000
  }s
MEMPOOL_SYNC_GRACE_PERIOD_MS:                              ${MEMPOOL_SYNC_GRACE_PERIOD_MS / 1000
  }s
AZTEC_LISTEN_FOR_CHAIN_INFO:                               ${AZTEC_LISTEN_FOR_CHAIN_INFO ? "✅" : "❌"
  }
CHAIN_INFO_POLL_INTERVAL_MS:                               ${CHAIN_INFO_POLL_INTERVAL_MS / 1000
  }s
AZTEC_LISTEN_FOR_L2_TIPS:                                  ${AZTEC_LISTEN_FOR_L2_TIPS ? "✅" : "❌"
  }
L2_TIPS_HEARTBEAT_INTERVAL_MS:                             ${L2_TIPS_HEARTBEAT_INTERVAL_MS / 1000
  }s
AZTEC_ENABLE_FULL_SWEEP_CATCHUP:                           ${AZTEC_ENABLE_FULL_SWEEP_CATCHUP ? "✅" : "❌"
  }
AZTEC_MAX_PRUNE_DEPTH:                                     ${AZTEC_MAX_PRUNE_DEPTH}
AZTEC_STREAM_STALL_ALERT_MS:                               ${AZTEC_STREAM_STALL_ALERT_MS / 1000}s
AZTEC_NODE_PROBE_TIMEOUT_MS:                               ${AZTEC_NODE_PROBE_TIMEOUT_MS / 1000}s
AZTEC_BLOCK_STREAM_BATCH_SIZE:                             ${AZTEC_BLOCK_STREAM_BATCH_SIZE}
AZTEC_PROVEN_BLOCKS_PER_PASS:                              ${AZTEC_PROVEN_BLOCKS_PER_PASS}
MAX_BATCH_SIZE_FETCH_MISSED_BLOCKS:                        ${MAX_BATCH_SIZE_FETCH_MISSED_BLOCKS}
L2_BLOCK_RANGE_REQUEST_MAX_RANGES:                         ${L2_BLOCK_RANGE_REQUEST_MAX_RANGES}
L2_BLOCK_RANGE_REQUEST_MAX_BLOCKS:                         ${L2_BLOCK_RANGE_REQUEST_MAX_BLOCKS}
L2_BLOCK_RANGE_REQUEST_MAX_AGE_MS:                         ${L2_BLOCK_RANGE_REQUEST_MAX_AGE_MS}
L2_BLOCK_RANGE_REQUEST_MAX_WIDTH:                          ${L2_BLOCK_RANGE_REQUEST_MAX_WIDTH}`;
