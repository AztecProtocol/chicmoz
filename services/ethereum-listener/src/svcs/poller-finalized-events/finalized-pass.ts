import { type Log } from "viem";
import { logger } from "../../logger.js";
import { getEarliestRollupBlockNumber } from "../../network-client/client/index.js";
import {
  type DeliveryArgs,
  type EventRoute,
  buildEventRoutes,
} from "../../network-client/contracts/event-routes.js";
import {
  GOVERNANCE_ADDRESS_EVENTS,
  forgetGovernanceAddresses,
} from "../../network-client/contracts/index.js";
import { type AztecContracts } from "../../network-client/contracts/utils.js";
import { describeError, summarizeError } from "../../utils/describe-error.js";
import { controllers as dbControllers } from "../database/index.js";
import { type HeightKey } from "../database/controllers/heights.js";
import { type LogRange, type StreamCursor, planRanges } from "./plan-ranges.js";
import { type LogFilter, logsOfRoute, readLogs } from "./read-logs.js";

/** A range ends at most this many blocks after its first. */
export const FINALIZED_SPAN = 500n;

/** One routed event, read up to the finalized block and stored per stream. */
type FinalizedStream = {
  route: EventRoute;
  key: HeightKey;
  /** For logs and errors. */
  name: string;
};

const toStream = (route: EventRoute): FinalizedStream => {
  // A generic event keeps a row of its own, apart from any structured one.
  const eventName = route.generic
    ? `${route.eventName}(generic)`
    : route.eventName;
  return {
    route,
    key: {
      contractName: route.contractName,
      contractAddress: route.address,
      eventName,
    },
    name: `${route.contractName} ${eventName}`,
  };
};

const filterOf = (streams: FinalizedStream[]): LogFilter => ({
  addresses: [...new Set(streams.map(({ route }) => route.address))],
  topics: [...new Set(streams.map(({ route }) => route.topic0))],
});

type FinalizedHead = NonNullable<DeliveryArgs["finalizedHead"]>;

/**
 * Hands the stream its logs; its callback stores `toBlock` as its height once
 * every log is handled. Resolves to how many logs it handled.
 */
const deliver = async (
  { route, key }: FinalizedStream,
  toBlock: bigint,
  logs: Log[],
  finalizedHead: FinalizedHead,
) => {
  const own = logsOfRoute(route, logs);
  await route.deliver(own, {
    isFinalized: true,
    updateHeight: () => undefined,
    storeHeight: () => dbControllers.setHeight({ ...key, height: toBlock }),
    finalizedHead,
  });
  if (
    own.length > 0 &&
    GOVERNANCE_ADDRESS_EVENTS.has(`${route.contractName} ${route.eventName}`)
  ) {
    // Its height is stored, so the next read is at that block or later.
    forgetGovernanceAddresses();
  }
  return own.length;
};

/** Reads one range and delivers it; resolves to what failed. */
const readRange = async (
  { fromBlock, toBlock, streams }: LogRange<FinalizedStream>,
  finalizedHead: FinalizedHead,
): Promise<string[]> => {
  const where = `L1 finalized blocks ${fromBlock} to ${toBlock}`;
  let logs: Log[];
  try {
    logs = await readLogs(filterOf(streams), fromBlock, toBlock);
  } catch (error) {
    logger.error(
      `${where}: the log read for ${streams.length} streams failed: ${describeError(error)}`,
    );
    return [`${where} (${summarizeError(error)})`];
  }
  const results = await Promise.allSettled(
    streams.map((stream) => deliver(stream, toBlock, logs, finalizedHead)),
  );
  const handled: string[] = [];
  const failures: string[] = [];
  results.forEach((result, i) => {
    const { name } = streams[i];
    if (result.status === "rejected") {
      const reason: unknown = result.reason;
      logger.error(`${name} finalized poll failed: ${describeError(reason)}`);
      failures.push(`${name} (${summarizeError(reason)})`);
    } else if (result.value > 0) {
      handled.push(`${name} ${result.value}`);
    }
  });
  logger.info(
    `${where}, ${streams.length} streams: ${handled.length > 0 ? handled.join(", ") : "no events"}`,
  );
  return failures;
};

/** Each stream's next block, and what failed for the streams left out. */
const readCursors = async (
  streams: FinalizedStream[],
  genesisBlock: bigint,
): Promise<{
  cursors: StreamCursor<FinalizedStream>[];
  failures: string[];
}> => {
  const results = await Promise.allSettled(
    streams.map(({ key }) =>
      dbControllers.getFinalizedResumeBlock(key, genesisBlock),
    ),
  );
  const cursors: StreamCursor<FinalizedStream>[] = [];
  const failures: string[] = [];
  results.forEach((result, i) => {
    const stream = streams[i];
    if (result.status === "fulfilled") {
      cursors.push({ stream, fromBlock: result.value });
      return;
    }
    const reason: unknown = result.reason;
    logger.error(
      `${stream.name}: its stored height could not be read: ${describeError(reason)}`,
    );
    failures.push(`${stream.name} (${summarizeError(reason)})`);
  });
  return { cursors, failures };
};

/**
 * One pass of the finalized poller: every routed event's stream is read from
 * its stored height up to at most FINALIZED_SPAN blocks further, never past
 * `finalized`, with one log query per height the streams are at. Each stream
 * stores the end of its range once its logs are handled, and keeps its height
 * when they are not. Rejects, once every range has settled, when any read or
 * stream failed. Resolves to how far the lowest stream is left behind.
 * `observedAt` is the listener's time when it read `finalized`.
 */
export const runFinalizedPass = async ({
  contracts,
  finalized,
  observedAt,
}: {
  contracts: AztecContracts;
  finalized: bigint;
  observedAt: number;
}): Promise<{ lag: bigint }> => {
  const { cursors, failures } = await readCursors(
    buildEventRoutes(contracts).map(toStream),
    // The genesis of the rollup these routes read, whatever is stored since.
    await getEarliestRollupBlockNumber(contracts.rollup.address),
  );
  const ranges = planRanges(cursors, finalized, FINALIZED_SPAN);
  const head = { blockNumber: finalized, observedAt };
  failures.push(
    ...(
      await Promise.all(ranges.map((range) => readRange(range, head)))
    ).flat(),
  );
  // A failed stream kept its stored height, so catch-up must not complete.
  if (failures.length > 0) {
    throw new Error(`finalized event polls failed: ${failures.join("; ")}`);
  }
  return { lag: ranges.length === 0 ? 0n : finalized - ranges[0].toBlock };
};
