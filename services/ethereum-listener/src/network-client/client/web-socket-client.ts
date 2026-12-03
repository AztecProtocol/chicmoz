import { randomUUID } from "node:crypto";
import {
  BaseError,
  type Chain,
  type EIP1193RequestFn,
  type PublicClient,
  RpcRequestError,
  type Transport,
  type WatchContractEventParameters,
  createPublicClient,
  createTransport,
} from "viem";
import { watchContractEvent } from "viem/actions";
import { type SocketRpcClient, getWebSocketRpcClient } from "viem/utils";
import { logger } from "../../logger.js";
import { summarizeError } from "../../utils/describe-error.js";
import { withRedactedErrors } from "./redacting-transport.js";

/** No usable L1 WebSocket right now; a later request reconnects. */
export class WebSocketUnavailableError extends BaseError {
  constructor(reason: string) {
    super("L1 WebSocket unavailable.", {
      details: reason,
      name: "WebSocketUnavailableError",
    });
  }
}

type RpcClient = SocketRpcClient<WebSocket>;
type RpcResponse = {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type DeliveredLog = {
  blockNumber: bigint | null;
  blockHash: string | null;
  logIndex: number | null;
  removed: boolean;
};

const reasonOf = (error: unknown) => {
  if (error instanceof BaseError || (error instanceof Error && error.message)) {
    return summarizeError(error);
  }
  // A failed handshake rejects with the socket's error event, which has no message.
  return "connection failed";
};

const isOpen = (rpc: RpcClient) => rpc.socket.readyState === rpc.socket.OPEN;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * A polling-only public client over one L1 WebSocket that survives outages of
 * any length: at most one connection attempt per `reconnectDelayMs`, one live
 * socket, and contract watchers that resume at their last delivered block,
 * skipping its logs already delivered, or after the finalized block when that
 * is later: after a reconnect a watcher skips its undelivered logs of blocks
 * that are already finalized.
 */
export const createWebSocketClient = ({
  chain,
  url,
  reconnectDelayMs = 2_000,
  reportIntervalMs = 60_000,
}: {
  chain: Chain;
  url: string;
  /** Minimum time between two connection attempts. */
  reconnectDelayMs?: number;
  /** Minimum time between two "still unavailable" log lines. */
  reportIntervalMs?: number;
}) => {
  let live: RpcClient | undefined;
  let dialing: Promise<RpcClient | undefined> | undefined;
  let lastDialAt = Number.NEGATIVE_INFINITY;
  let lastReason = "connection lost";
  let connectedOnce = false;
  let closed = false;
  let outage:
    | { since: number; reportedAt: number; unreported: number }
    | undefined;
  const onReconnect = new Set<(finalized?: bigint) => void>();

  const notifyReconnect = (finalized?: bigint) => {
    for (const listener of onReconnect) {
      try {
        listener(finalized);
      } catch (error) {
        logger.error(
          `L1 WebSocket reconnect listener failed: ${reasonOf(error)}`,
        );
      }
    }
  };

  /** Counts one failed request towards the outage report. */
  const unavailable = (reason: string) => {
    const now = Date.now();
    if (!outage) {
      outage = { since: now, reportedAt: now, unreported: 0 };
      logger.error(
        `L1 WebSocket unavailable (${reason}); reconnecting at most every ${reconnectDelayMs} ms`,
      );
    } else if (now - outage.reportedAt >= reportIntervalMs) {
      logger.error(
        `L1 WebSocket still unavailable after ${seconds(now - outage.since)} (last: ${reason}); failed requests since the last report: ${outage.unreported + 1}`,
      );
      outage.reportedAt = now;
      outage.unreported = 0;
    } else {
      outage.unreported++;
    }
    return new WebSocketUnavailableError(reason);
  };

  const evict = (rpc: RpcClient) => {
    if (live !== rpc) {
      return;
    }
    live = undefined;
    rpc.close();
  };

  /** Resolves undefined on failure, with the cause in lastReason. */
  const dial = async () => {
    let rpc: RpcClient;
    try {
      // viem's reconnect gives up after a few attempts, and each failed attempt
      // fires both error and close, so raising the limit grows attempts exponentially.
      rpc = await getWebSocketRpcClient(url, { reconnect: false });
    } catch (error) {
      lastReason = reasonOf(error);
      return undefined;
    }
    if (closed) {
      rpc.close();
      return undefined;
    }
    live = rpc;
    if (outage) {
      logger.info(
        `L1 WebSocket reconnected after ${seconds(Date.now() - outage.since)}; failed requests since the last report: ${outage.unreported}`,
      );
      outage = undefined;
    }
    if (connectedOnce) {
      notifyReconnect();
      if (onReconnect.size > 0) {
        base.getBlock({ blockTag: "finalized" }).then(
          ({ number }) => notifyReconnect(number),
          (error: unknown) => {
            logger.warn(
              `L1 WebSocket watchers resume at their last delivered block: the finalized block is unreadable (${reasonOf(error)})`,
            );
          },
        );
      }
    }
    connectedOnce = true;
    return rpc;
  };

  /** The live client, the pending dial, or undefined when no dial is due yet. */
  const connect = async () => {
    if (closed) {
      return undefined;
    }
    if (live && isOpen(live)) {
      return live;
    }
    if (live) {
      lastReason = "connection lost";
      evict(live);
    }
    if (!dialing) {
      if (Date.now() - lastDialAt < reconnectDelayMs) {
        return undefined;
      }
      lastDialAt = Date.now();
      dialing = dial().finally(() => {
        dialing = undefined;
      });
    }
    return dialing;
  };

  const transport: Transport = ({ timeout = 10_000 }) => {
    const send = async (body: { method: string; params?: unknown }) => {
      const rpc = await connect();
      if (!rpc) {
        throw unavailable(lastReason);
      }
      try {
        const response: RpcResponse = await rpc.requestAsync({
          body,
          timeout,
        });
        if (response.error) {
          throw new RpcRequestError({ body, error: response.error, url });
        }
        return response.result;
      } catch (error) {
        if (isOpen(rpc)) {
          throw error;
        }
        evict(rpc);
        lastReason = reasonOf(error);
        throw unavailable(lastReason);
      }
    };
    const request = (args: { method: string; params?: unknown }) =>
      args.method === "eth_uninstallFilter"
        ? // viem's watcher cleanup awaits this before it stops its poll loop and
          // never catches, so a rejection keeps the loop alive and goes unhandled.
          send(args).catch((error: unknown) => {
            if (!(error instanceof WebSocketUnavailableError)) {
              logger.warn(
                `eth_uninstallFilter failed, treating the filter as gone: ${reasonOf(error)}`,
              );
            }
            return false;
          })
        : send(args);
    return createTransport({
      key: "webSocket",
      name: "WebSocket JSON-RPC",
      // Not "webSocket": viem would pick eth_subscribe for watchers without a
      // bigint fromBlock, which this transport does not implement.
      type: "pollingWebSocket",
      timeout,
      request: request as EIP1193RequestFn,
    });
  };

  const base = createPublicClient({
    chain,
    ccipRead: false,
    transport: withRedactedErrors(transport),
  });

  // After a reconnect every watcher restarts: its filters at the block of the
  // last log it delivered, without delivering that block's logs again, and
  // viem's eth_getLogs fallback after that block. Once the finalized block is
  // read, a watcher that would resume at or below it restarts after it: one
  // eth_getLogs range across a long outage is refused on every poll by
  // endpoints that cap the range.
  const watchAcrossReconnects = (parameters: WatchContractEventParameters) => {
    /** The block after the last one a notification named: where viem's eth_getLogs fallback starts. */
    let next = parameters.fromBlock;
    /** Block of the last delivered log; filters start there. */
    let lastDelivered: bigint | undefined;
    /** Block hash and log index of each log delivered at block lastDelivered. */
    let deliveredAt = new Set<string>();
    const resuming = {
      ...base,
      // viem re-creates a filter the node reports lost from the fromBlock its
      // loop started with; once a log was delivered, filters start at its block.
      createContractEventFilter: (
        args: Parameters<typeof base.createContractEventFilter>[0],
      ) =>
        base.createContractEventFilter({
          ...args,
          fromBlock: lastDelivered ?? args.fromBlock,
        }),
    };
    const idOf = ({ blockHash, logIndex }: DeliveredLog) =>
      blockHash === null || logIndex === null
        ? undefined
        : `${blockHash}:${logIndex}`;
    // Logs are judged against the last delivered block from before the
    // callback, as a node may list a newer block first, and against
    // identities in answer order. With batch: false a callback holds one log.
    const keepNew = <T extends DeliveredLog>(logs: T[]) => {
      const cursor = lastDelivered;
      let seen = new Set(deliveredAt);
      const kept = logs.filter((log) => {
        const id = idOf(log);
        if (id === undefined) {
          return true;
        }
        if (log.removed) {
          seen.delete(id);
          return true;
        }
        if (log.blockNumber !== cursor) {
          return true;
        }
        if (seen.has(id)) {
          return false;
        }
        seen.add(id);
        return true;
      });
      for (const log of kept) {
        if (log.blockNumber === null) {
          continue;
        }
        if (next === undefined || log.blockNumber >= next) {
          next = log.blockNumber + 1n;
        }
        const id = idOf(log);
        if (id === undefined) {
          continue;
        }
        if (log.removed) {
          seen.delete(id);
        } else if (
          lastDelivered === undefined ||
          log.blockNumber > lastDelivered
        ) {
          lastDelivered = log.blockNumber;
          seen = new Set([id]);
        } else if (log.blockNumber === lastDelivered) {
          seen.add(id);
        }
      }
      deliveredAt = seen;
      return kept;
    };
    const start = () =>
      // viem shares one poll loop per observer id, which includes client.uid; a
      // fresh uid keeps a superseded loop's in-flight poll away from these callbacks.
      watchContractEvent(
        { ...resuming, uid: randomUUID() },
        {
          ...parameters,
          fromBlock: next,
          onLogs: (logs) => {
            const fresh = keepNew(logs);
            if (fresh.length > 0) {
              parameters.onLogs(fresh);
            }
          },
          onError: (error) => {
            // Already counted in the transport's outage report.
            if (!(error instanceof WebSocketUnavailableError)) {
              parameters.onError?.(error);
            }
          },
        },
      );
    let unwatch = start();
    const restart = (finalized?: bigint) => {
      if (finalized !== undefined) {
        if (next === undefined || finalized < next) {
          return;
        }
        next = finalized + 1n;
        lastDelivered = undefined;
        deliveredAt = new Set();
      }
      unwatch();
      unwatch = start();
    };
    onReconnect.add(restart);
    return () => {
      onReconnect.delete(restart);
      unwatch();
    };
  };

  const client = {
    ...base,
    watchContractEvent: watchAcrossReconnects,
  } as PublicClient;

  return {
    client,
    /** Stops reconnecting and closes the live socket. */
    close: () => {
      closed = true;
      lastReason = "client closed";
      onReconnect.clear();
      if (live) {
        evict(live);
      }
    },
  };
};
