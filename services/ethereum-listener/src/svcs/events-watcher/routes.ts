import { type AbiEvent, type Hex, decodeEventLog } from "viem";
import { type onLogsLogs } from "../../network-client/contracts/callbacks/index.js";
import {
  buildEventRoutes,
  routeKey,
} from "../../network-client/contracts/event-routes.js";
import { type AztecContracts } from "../../network-client/contracts/utils.js";
import { type CheckedLog } from "./raw-logs.js";

export { routeKey };

type DecodedLog = onLogsLogs[number] & {
  /** The block's time in seconds, when the node sent it. */
  blockTimestamp?: Hex;
};

export type LiveRoute = {
  contractName: keyof AztecContracts;
  eventName: string;
  /** Published as a generic contract event rather than through its own handler. */
  generic: boolean;
  abiEvent: AbiEvent;
  handle: (log: DecodedLog) => Promise<void>;
};

export type LiveRoutes = {
  /** By `routeKey` of the log's address and first topic. */
  byKey: Map<string, LiveRoute>;
  /** Every routed address, lower-cased, once. */
  addresses: Hex[];
  /** Every routed first topic, once. */
  topics: Hex[];
};

// Live delivery stores no height: the finalized poller owns the stored ones.
const LIVE = {
  isFinalized: false,
  updateHeight: () => undefined,
  storeHeight: () => Promise.resolve(),
};

/** One handler per (contract address, event), from `buildEventRoutes`. */
export const buildLiveRoutes = (contracts: AztecContracts): LiveRoutes => {
  const byKey = new Map<string, LiveRoute>();
  for (const route of buildEventRoutes(contracts)) {
    const { contractName, eventName, generic, abiEvent, deliver } = route;
    byKey.set(routeKey(route.address, route.topic0), {
      contractName,
      eventName,
      generic,
      abiEvent,
      handle: (log) => deliver([log], LIVE),
    });
  }
  const keys = [...byKey.keys()].map((key) => key.split(" ") as [Hex, Hex]);
  return {
    byKey,
    addresses: [...new Set(keys.map(([address]) => address))],
    topics: [...new Set(keys.map(([, topic]) => topic))],
  };
};

/**
 * The log as viem's log reads hand it to a handler, built from its checked
 * fields, with its event's name and arguments. Throws when the log does not
 * match the route's event exactly.
 */
export const decodeRoutedLog = (
  route: LiveRoute,
  log: CheckedLog,
): DecodedLog => {
  const { eventName, args } = decodeEventLog({
    abi: [route.abiEvent],
    data: log.data,
    // viem matches the selector in lowercase only; the node may answer in
    // either case.
    topics: log.topics.map((topic) => topic.toLowerCase()) as [Hex, ...Hex[]],
    strict: true,
  });
  return {
    address: log.address,
    blockHash: log.blockHash,
    blockNumber: log.blockNumber,
    ...(log.blockTimestamp === undefined
      ? {}
      : { blockTimestamp: log.blockTimestamp }),
    data: log.data,
    logIndex: Number(log.logIndex),
    removed: false,
    topics: log.topics as [Hex, ...Hex[]],
    transactionHash: log.transactionHash,
    transactionIndex: Number(log.transactionIndex),
    args: args as Record<string, unknown>,
    eventName,
  } as DecodedLog;
};
