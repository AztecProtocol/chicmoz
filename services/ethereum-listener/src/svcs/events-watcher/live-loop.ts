import {
  BaseError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  toHex,
} from "viem";
import { z } from "zod";
import { logger } from "../../logger.js";
import { summarizeError } from "../../utils/describe-error.js";
import { createOutageReport } from "../../utils/outage-report.js";
import {
  PublishError,
  type PublishWatch,
  watchPublishes,
} from "../message-bus/index.js";
import {
  type CheckedLog,
  InvalidAnswerError,
  checkLogsAnswer,
  quantitySchema,
} from "./raw-logs.js";
import {
  type LiveRoute,
  type LiveRoutes,
  decodeRoutedLog,
  routeKey,
} from "./routes.js";

/** Blocks behind the head: a reorg of the head alone is never read. */
const LAG = 1n;
const MAX_RANGE = 100n;
/** Further behind than this, the finalized block is read again, and skipped to. */
const FAR_BEHIND = 32n;
/** Polls in a row with the head more than FAR_BEHIND below the cursor before it is reset. */
const FAR_BELOW_POLLS = 3;
const CATCH_UP_DELAY_MS = 1_000;
const BACKOFF_MS = [12_000, 24_000, 48_000, 60_000];
/** Shared by the requests of one poll; handlers' own reads are not bound by it. */
const POLL_DEADLINE_MS = 30_000;
const WATCHDOG_MS = 60_000;
const MAX_STRIKES = 3;
const STOP_WAIT_MS = 10_000;
const MAX_REASON_LENGTH = 300;

/** viem's `request`, untyped: the answers are checked here. */
export type RawRequest = (
  args: { method: string; params: unknown[] },
  options: { retryCount: number },
) => Promise<unknown>;

class PollDeadlineError extends Error {
  constructor(method: string) {
    super(`${method} did not answer within the poll's ${POLL_DEADLINE_MS} ms`);
    this.name = "PollDeadlineError";
  }
}

/** A poll that ended at a log whose delivery failed, before its block. */
class PollHold extends Error {
  constructor(
    readonly kind: "publish" | "handler",
    readonly where: string,
    readonly reason: unknown,
  ) {
    super(`${kind} of ${where} failed`);
    this.name = "PollHold";
  }
}

class LoopStoppedError extends Error {
  constructor() {
    super("the live loop is stopped");
    this.name = "LoopStoppedError";
  }
}

class ChainMismatchError extends Error {
  constructor(actual: number, expected: number) {
    super(`the L1 node is on chain ${actual}, not ${expected}`);
    this.name = "ChainMismatchError";
  }
}

const finalizedBlockSchema = z.object({ number: quantitySchema });

const answerOf = <T>(schema: z.ZodType<T>, answer: unknown, what: string) => {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    throw new InvalidAnswerError(`${what} is malformed`);
  }
  return parsed.data;
};

const classOf = (error: unknown) => {
  if (error instanceof PollDeadlineError || error instanceof TimeoutError) {
    return "timeout";
  }
  if (error instanceof InvalidAnswerError) {
    return "invalid answer";
  }
  if (error instanceof BaseError) {
    const http = error.walk((cause) => cause instanceof HttpRequestError);
    if (http instanceof HttpRequestError && http.status !== undefined) {
      return `HTTP status ${http.status}`;
    }
    const rpc = error.walk((cause) => cause instanceof RpcRequestError);
    if (rpc instanceof RpcRequestError) {
      return `JSON-RPC code ${rpc.code}`;
    }
  }
  return "request";
};

const shortSummary = (error: unknown) =>
  summarizeError(error).slice(0, MAX_REASON_LENGTH);

const reasonOf = (error: unknown) =>
  error instanceof PollHold
    ? `${error.kind} of ${error.where}: ${shortSummary(error.reason)}`
    : `${classOf(error)}: ${shortSummary(error)}`;

type RoutedLog = CheckedLog & { route: LiveRoute };

type Stage =
  | { name: "reading" }
  | { name: "handler"; where: string; watch: PublishWatch };

const describeStage = (stage: Stage) =>
  stage.name === "reading"
    ? "reading from the L1 node"
    : `handling ${stage.where}${stage.watch.topic ? `, publishing to ${stage.watch.topic}` : ""}`;

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/**
 * Reads the routed L1 events in block ranges, `LAG` blocks behind the head and
 * after the finalized block (whose events are the finalized poller's), and
 * hands each log to its route in (block, log index) order, one at a time.
 * Keeps no state beyond the process: every start begins after the finalized
 * block.
 */
export const createLiveLoop = ({
  request,
  routes,
  intervalMs,
  chainId,
  enforceChainId,
}: {
  request: RawRequest;
  routes: LiveRoutes;
  /** Between two polls once the loop has read up to its target. */
  intervalMs: number;
  /** What `eth_chainId` must answer. */
  chainId: number | undefined;
  /** A mismatch stops the loop; otherwise it is logged and the loop goes on. */
  enforceChainId: boolean;
}) => {
  /** The last block whose logs were all handled. */
  let cursor: bigint | undefined;
  let stopped = false;
  let chainChecked = chainId === undefined;
  let failedPolls = 0;
  /** Polls in a row, none failed, that read a head far below the cursor. */
  let farBelowPolls = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextPollAt: number | undefined;
  let polling: Promise<void> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let stage: Stage = { name: "reading" };
  /** Failed deliveries of each log in a block after the cursor. */
  const strikes = new Map<string, { blockNumber: bigint; count: number }>();
  const outage = createOutageReport({ subject: "L1 live event poll" });

  const moveCursor = (to: bigint) => {
    cursor = to;
    for (const [key, { blockNumber }] of strikes) {
      if (blockNumber <= to) {
        strikes.delete(key);
      }
    }
  };

  const read = async (
    deadlineAt: number,
    method: string,
    params: unknown[],
  ) => {
    if (stopped) {
      throw new LoopStoppedError();
    }
    const answer = request({ method, params }, { retryCount: 0 });
    // Abandoned at the deadline, the request may still reject: that is expected.
    answer.catch(() => undefined);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        answer,
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(
            () => reject(new PollDeadlineError(method)),
            Math.max(0, deadlineAt - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  };

  const checkChain = async (deadlineAt: number) => {
    const actual = Number(
      answerOf(
        quantitySchema,
        await read(deadlineAt, "eth_chainId", []),
        "eth_chainId",
      ),
    );
    if (chainId !== undefined && actual !== chainId) {
      if (enforceChainId) {
        throw new ChainMismatchError(actual, chainId);
      }
      logger.warn(
        `L1 live events: the L1 node is on chain ${actual}, not ${chainId}; going on, as this network's chain is not checked`,
      );
    }
    chainChecked = true;
  };

  const routed = (logs: CheckedLog[], fromBlock: bigint, toBlock: bigint) => {
    const dropped = { removed: 0, unrouted: 0, repeated: 0 };
    const positions = new Set<string>();
    const kept: RoutedLog[] = [];
    for (const log of logs) {
      const route = routes.byKey.get(routeKey(log.address, log.topics[0]));
      const position = `${log.blockNumber}:${log.logIndex}`;
      if (log.removed) {
        dropped.removed++;
      } else if (route === undefined) {
        dropped.unrouted++;
      } else if (positions.has(position)) {
        dropped.repeated++;
      } else {
        positions.add(position);
        kept.push({ ...log, route });
      }
    }
    if (dropped.removed + dropped.unrouted + dropped.repeated > 0) {
      logger.warn(
        `L1 live blocks ${fromBlock} to ${toBlock}: dropped ${dropped.removed} removed, ${dropped.unrouted} unrouted and ${dropped.repeated} repeated logs`,
      );
    }
    return kept.sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? Number(a.logIndex - b.logIndex)
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
  };

  /** Resolves true when the log was delivered, false when it was skipped. */
  const deliver = async (log: RoutedLog) => {
    const where = `${log.route.contractName} ${log.route.eventName} in L1 block ${log.blockNumber}, log ${log.logIndex}`;
    const strikeKey = `${log.blockHash.toLowerCase()}:${log.logIndex}`;
    const struck = strikes.get(strikeKey)?.count ?? 0;
    if (struck >= MAX_STRIKES) {
      return false;
    }
    let decoded;
    try {
      decoded = decodeRoutedLog(log.route, log);
    } catch (error) {
      logger.error(
        `L1 live ${where} skipped: it does not decode as its event (${shortSummary(error)})`,
      );
      return false;
    }
    const watch: PublishWatch = {};
    stage = { name: "handler", where, watch };
    try {
      await watchPublishes(watch, () => log.route.handle(decoded));
      return true;
    } catch (error) {
      if (!(error instanceof PublishError)) {
        strikes.set(strikeKey, {
          blockNumber: log.blockNumber,
          count: struck + 1,
        });
        if (struck + 1 >= MAX_STRIKES) {
          logger.error(
            `L1 live ${where} skipped after ${MAX_STRIKES} failed polls: ${shortSummary(error)}`,
          );
          return false;
        }
      }
      // Every log of the earlier blocks was handled.
      if (cursor === undefined || log.blockNumber - 1n > cursor) {
        moveCursor(log.blockNumber - 1n);
      }
      throw new PollHold(
        error instanceof PublishError ? "publish" : "handler",
        where,
        error,
      );
    }
  };

  /** Resolves "behind" when the loop has more blocks to read at once. */
  const poll = async (): Promise<"behind" | "caught up" | "stopped"> => {
    const deadlineAt = Date.now() + POLL_DEADLINE_MS;
    stage = { name: "reading" };
    if (!chainChecked) {
      await checkChain(deadlineAt);
    }
    const head = answerOf(
      quantitySchema,
      await read(deadlineAt, "eth_blockNumber", []),
      "eth_blockNumber",
    );
    // Poll after poll, a head far below the cursor means an earlier answer
    // came from a node far ahead or on another chain; once, it may be a
    // lagging node behind a balancer.
    if (cursor !== undefined && cursor - head > FAR_BEHIND) {
      farBelowPolls++;
    } else {
      farBelowPolls = 0;
    }
    const restart = farBelowPolls >= FAR_BELOW_POLLS;
    const target = head - LAG;
    // The cursor takes this only once the finalized block passes its check.
    let from = restart ? undefined : cursor;
    if (from === undefined || failedPolls > 0 || target - from > FAR_BEHIND) {
      const { number: finalized } = answerOf(
        finalizedBlockSchema,
        await read(deadlineAt, "eth_getBlockByNumber", ["finalized", false]),
        "the finalized block",
      );
      if (finalized > head) {
        throw new InvalidAnswerError(
          `the finalized block ${finalized} is above the head ${head}`,
        );
      }
      if (from === undefined || finalized > from) {
        from = finalized;
      }
    }
    if (restart) {
      logger.error(
        `L1 live events: the head has been more than ${FAR_BEHIND} blocks below block ${cursor}, the last handled, for ${FAR_BELOW_POLLS} polls, and is ${head}; starting again after the finalized block`,
      );
      farBelowPolls = 0;
      strikes.clear();
    }
    moveCursor(from);
    if (target <= from) {
      return "caught up";
    }
    const fromBlock = from + 1n;
    const toBlock = target - from > MAX_RANGE ? from + MAX_RANGE : target;
    const answer = await read(deadlineAt, "eth_getLogs", [
      {
        fromBlock: toHex(fromBlock),
        toBlock: toHex(toBlock),
        address: routes.addresses,
        topics: [routes.topics],
      },
    ]);
    const logs = routed(
      checkLogsAnswer(answer, { fromBlock, toBlock }),
      fromBlock,
      toBlock,
    );
    const delivered = new Map<string, number>();
    for (const log of logs) {
      if (stopped) {
        return "stopped";
      }
      if (await deliver(log)) {
        const { eventName } = log.route;
        delivered.set(eventName, (delivered.get(eventName) ?? 0) + 1);
      }
    }
    moveCursor(toBlock);
    if (delivered.size > 0) {
      logger.info(
        `L1 live events of blocks ${fromBlock} to ${toBlock}: ${[...delivered].map(([eventName, count]) => `${eventName} ${count}`).join(", ")}`,
      );
    }
    return toBlock < target ? "behind" : "caught up";
  };

  const schedule = (delayMs: number) => {
    nextPollAt = Date.now() + delayMs;
    timer = setTimeout(() => {
      timer = undefined;
      nextPollAt = undefined;
      polling = run()
        .catch((error: unknown) => {
          logger.error(`L1 live event poll crashed: ${shortSummary(error)}`);
        })
        .finally(() => {
          polling = undefined;
        });
    }, delayMs);
  };

  const run = async () => {
    if (stopped) {
      return;
    }
    const startedAt = Date.now();
    watchdog = setInterval(() => {
      logger.error(
        `L1 live event poll still running after ${seconds(Date.now() - startedAt)}: ${describeStage(stage)}`,
      );
    }, WATCHDOG_MS);
    let delayMs: number;
    try {
      const outcome = await poll();
      if (outcome === "stopped") {
        return;
      }
      outage.succeeded();
      failedPolls = 0;
      delayMs = outcome === "behind" ? CATCH_UP_DELAY_MS : intervalMs;
    } catch (error) {
      if (stopped) {
        return;
      }
      if (error instanceof ChainMismatchError) {
        stopped = true;
        logger.error(
          `L1 live events stopped: ${error.message}. Check ETHEREUM_HTTP_RPC_URL`,
        );
        return;
      }
      failedPolls++;
      farBelowPolls = 0;
      delayMs = BACKOFF_MS[Math.min(failedPolls, BACKOFF_MS.length) - 1];
      outage.failed(reasonOf(error), `next poll in ${seconds(delayMs)}`);
    } finally {
      clearInterval(watchdog);
    }
    if (!stopped) {
      schedule(delayMs);
    }
  };

  return {
    start: () => {
      if (!stopped && timer === undefined && polling === undefined) {
        schedule(0);
      }
    },
    /**
     * No poll, handler or publish of this loop starts after this is called;
     * resolves once the poll under way ends, or after STOP_WAIT_MS.
     */
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      nextPollAt = undefined;
      if (polling === undefined) {
        return;
      }
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        polling,
        new Promise((resolve) => {
          wait = setTimeout(resolve, STOP_WAIT_MS);
        }),
      ]);
      clearTimeout(wait);
      // A poll stuck past the wait would otherwise go on reporting.
      clearInterval(watchdog);
    },
    status: () => ({ cursor, nextPollAt, stopped, failingLogs: strikes.size }),
  };
};

export type LiveLoop = ReturnType<typeof createLiveLoop>;
