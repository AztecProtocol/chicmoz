import {
  type Address,
  BaseError,
  type Hex,
  type Log,
  type RpcLog,
  formatLog,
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
import { checkLogsAnswer } from "../events-watcher/raw-logs.js";

/** Logs of any of `addresses` whose first topic is any of `topics`. */
export type LogFilter = { addresses: Address[]; topics: Hex[] };

// How nodes refuse a log query for its size: too many results, too large an
// answer, or too wide a block range. A rate limit matches none of these.
const LOGS_LIMIT_PATTERNS = [
  /more than [\d,]+ (results|logs)/i,
  /response size/i,
  /block range/i,
  /range (is )?too (large|wide|big)/i,
  /exceeds? (the )?max(imum)? (results|range|block range)/i,
  /too many (results|logs)/i,
  /limited to (a )?[\d,]+ (block )?range/i,
];

/** Whether the node refused the query for its size, so a narrower one may pass. */
export const isLogsLimitError = (error: unknown) =>
  error instanceof BaseError &&
  error.walk((cause) => {
    const text =
      cause instanceof BaseError ? cause.details : String(cause ?? "");
    return LOGS_LIMIT_PATTERNS.some((pattern) => pattern.test(text));
  }) !== null;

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
  let answer: RpcLog[];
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
    if (fromBlock === toBlock || !isLogsLimitError(error)) {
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
  checkLogsAnswer(answer, { fromBlock, toBlock });
  return answer.map((log) => formatLog(log));
};

/**
 * The route's logs among `logs`, from `fromBlock` on, decoded as viem's
 * `getContractEvents` decodes one event's logs: not strictly, so a log whose
 * data does not fit the event reaches its handler without arguments.
 */
export const logsOfRoute = (
  route: EventRoute,
  fromBlock: bigint,
  logs: Log[],
): onLogsLogs => {
  const key = routeKey(route.address, route.topic0);
  return parseEventLogs({
    abi: [route.abiEvent],
    logs: logs.filter(
      (log) =>
        log.blockNumber !== null &&
        log.blockNumber >= fromBlock &&
        routeKey(log.address, log.topics[0] ?? "") === key,
    ),
    strict: false,
    // viem types args as a list for events with unnamed inputs; every routed
    // event names its inputs.
  }) as onLogsLogs;
};
