import {
  type Address,
  BaseError,
  type Hex,
  HttpRequestError,
  type Log,
  RpcRequestError,
  parseEventLogs,
  toHex,
} from "viem";
import { logger } from "../../logger.js";
import { getPublicHttpClient } from "../../network-client/client/index.js";
import { type onLogsLogs } from "../../network-client/contracts/callbacks/index.js";
import {
  type EventRoute,
  routeKey,
} from "../../network-client/contracts/event-routes.js";
import { summarizeError } from "../../utils/describe-error.js";
import {
  type CheckedLog,
  checkLogsAnswer,
} from "../events-watcher/raw-logs.js";

/** Logs of any of `addresses` whose first topic is any of `topics`. */
export type LogFilter = { addresses: Address[]; topics: Hex[] };

// How nodes refuse a log query for its size: too many results, too large an
// answer, or too wide a block range. A range past the node's head is none.
const LOGS_LIMIT_PATTERNS = [
  /more than [\d,]+ (results|logs)/i,
  /response size/i,
  /exceed(s|ed)? (the )?max(imum)? (\w+ )?(block|range|result|log|response)/i,
  /max(imum)? (rpc |block )?range/i,
  /block range limit/i,
  /range (is )?too (large|wide|big)/i,
  /too many (results|logs)/i,
  /limited to (a )?[\d,]+ (blocks? )?range/i,
  /up to (a )?[\d,]+k? blocks? range/i,
];

// How nodes refuse a query for its rate or an exhausted quota, whatever else
// the text names: no narrower query cures either.
const RATE_LIMIT_PATTERN =
  /rate.?limit|too many requests|request count|requests? per|compute units|throughput|quota/i;

const textOf = (cause: unknown) =>
  cause instanceof BaseError ? cause.details : String(cause ?? "");

const isRateLimit = (cause: unknown) =>
  (cause instanceof HttpRequestError && cause.status === 429) ||
  (cause instanceof RpcRequestError && cause.code === 429) ||
  RATE_LIMIT_PATTERN.test(textOf(cause));

/**
 * Whether the node refused the query for its size, so a narrower one may pass.
 * A rate limit never is: narrower queries would only multiply it.
 */
export const isLogsLimitError = (error: unknown) =>
  error instanceof BaseError &&
  error.walk(isRateLimit) === null &&
  error.walk((cause) =>
    LOGS_LIMIT_PATTERNS.some((pattern) => pattern.test(textOf(cause))),
  ) !== null;

/** viem's `Log`, and the block time a node may add to it. */
type FormattedLog = Log & { blockTimestamp?: Hex };

/**
 * A checked log as viem's `formatLog` gives it, built from its checked fields
 * alone: a field the node adds, such as `args`, would otherwise override the
 * decoded one. Topics are lowercased, the only case viem matches a selector in.
 */
const toLog = ({
  blockTimestamp,
  removed,
  logIndex,
  transactionIndex,
  topics,
  ...fields
}: CheckedLog): FormattedLog => ({
  ...fields,
  ...(blockTimestamp === undefined ? {} : { blockTimestamp }),
  removed: removed ?? false,
  logIndex: Number(logIndex),
  transactionIndex: Number(transactionIndex),
  // The answer's check requires one to four topics.
  topics: topics.map((topic) => topic.toLowerCase() as Hex) as [Hex, ...Hex[]],
});

/**
 * The logs of `filter` in blocks `fromBlock` to `toBlock`, as viem formats
 * them, in the node's order. A query the node refuses for its size is read as
 * two halves, the first in full before the second, down to single blocks; so
 * a refusal that no narrowing cures gives up after one query per halving.
 * Any other failure rejects, after the client's own retries.
 */
export const readLogs = async (
  filter: LogFilter,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<Log[]> => {
  let answer: unknown;
  try {
    answer = await getPublicHttpClient().request({
      method: "eth_getLogs",
      params: [
        {
          address: filter.addresses,
          topics: [filter.topics],
          fromBlock: toHex(fromBlock),
          toBlock: toHex(toBlock),
        },
      ],
    });
  } catch (error) {
    if (fromBlock >= toBlock || !isLogsLimitError(error)) {
      throw error;
    }
    const middle = fromBlock + (toBlock - fromBlock) / 2n;
    logger.warn(
      `L1 finalized blocks ${fromBlock} to ${toBlock}: reading them as two halves, the node refused the log query: ${summarizeError(error)}`,
    );
    const first = await readLogs(filter, fromBlock, middle);
    return [...first, ...(await readLogs(filter, middle + 1n, toBlock))];
  }
  // Throws unless every log is well formed and inside the range asked.
  return checkLogsAnswer(answer, { fromBlock, toBlock }).map(toLog);
};

/**
 * The route's logs among `logs`, decoded as viem's `getContractEvents`
 * decodes one event's logs: not strictly, so a log whose data does not fit
 * the event reaches its handler without arguments.
 */
export const logsOfRoute = (route: EventRoute, logs: Log[]): onLogsLogs => {
  const key = routeKey(route.address, route.topic0);
  return parseEventLogs({
    abi: [route.abiEvent],
    logs: logs.filter(
      (log) => routeKey(log.address, log.topics[0] ?? "") === key,
    ),
    strict: false,
    // viem types args as a list for events with unnamed inputs; every routed
    // event names its inputs.
  }) as onLogsLogs;
};
