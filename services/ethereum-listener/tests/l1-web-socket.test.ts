import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import {
  type Hex,
  encodeEventTopics,
  getContract,
  pad,
  parseAbi,
  toHex,
} from "viem";
import { foundry } from "viem/chains";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createWebSocketClient } from "../src/network-client/client/web-socket-client.js";

const lines = vi.hoisted(() => [] as string[]);
vi.mock("../src/logger.js", () => {
  const log = (line: string) => {
    lines.push(line);
  };
  return { logger: { debug: log, info: log, warn: log, error: log } };
});

beforeEach(() => {
  lines.length = 0;
});

const DELAY_MS = 50;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const abi = parseAbi(["event Foo(uint256 indexed x)"]);
const address = "0x00000000000000000000000000000000000000aa";
const logAt = (block: bigint, removed = false) => ({
  address,
  topics: encodeEventTopics({ abi, eventName: "Foo", args: { x: block } }),
  data: "0x",
  blockNumber: toHex(block),
  blockHash: pad(toHex(block), { size: 32 }),
  transactionHash: pad(toHex(block), { size: 32 }),
  transactionIndex: "0x0",
  logIndex: "0x0",
  removed,
});

type Chain = {
  head: bigint;
  logs: Map<bigint, ReturnType<typeof logAt>[]>;
  /** Number of the block answered for the "finalized" tag, or none. */
  finalized?: bigint;
};
/** Filter id to the first block its next getFilterChanges returns. */
type Filters = Map<string, bigint>;
let filterIds = 0;

/**
 * JSON-RPC over WebSocket. A new filter's first getFilterChanges returns the
 * logs since its fromBlock, as anvil does, so a filter re-created from an old
 * block re-delivers. A filter from a block ahead of the head is refused.
 */
const startNode = async ({
  port = 0,
  chain = { head: 100n, logs: new Map() },
  filters = new Map(),
  handshakeDelayMs = 0,
  uninstallDelayMs = 0,
  refuseFilters = false,
  maxRange,
}: {
  port?: number;
  chain?: Chain;
  filters?: Filters;
  handshakeDelayMs?: number;
  /** Answers eth_uninstallFilter after later requests, as a node serving calls concurrently may. */
  uninstallDelayMs?: number;
  /** Refuses eth_newFilter, so watchers fall back to eth_getLogs. */
  refuseFilters?: boolean;
  /** Most blocks one eth_getLogs may span. */
  maxRange?: bigint;
} = {}) => {
  const newFilters: bigint[] = [];
  let polls = 0;
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port,
    verifyClient: (_info, accept) =>
      setTimeout(() => accept(true), handshakeDelayMs),
  });
  await once(wss, "listening");
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const { id, method, params } = JSON.parse(String(data)) as {
        id: number;
        method: string;
        params?: [unknown];
      };
      const reply = (result: unknown) =>
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      const unknownFilter = () =>
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "filter not found" },
          }),
        );
      const refuse = (code: number, message: string) =>
        socket.send(
          JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }),
        );
      const filterId = String(params?.[0]);
      switch (method) {
        case "eth_blockNumber":
          return reply(toHex(chain.head));
        case "eth_getBlockByNumber": {
          const n = params?.[0] === "finalized" ? chain.finalized : undefined;
          if (n === undefined) {
            return reply(null);
          }
          const hash = pad(toHex(n), { size: 32 });
          return reply({ number: toHex(n), hash, timestamp: "0x0" });
        }
        case "eth_newFilter": {
          const { fromBlock } = params?.[0] as { fromBlock: Hex };
          if (refuseFilters) {
            return refuse(-32601, "method not supported");
          }
          newFilters.push(BigInt(fromBlock));
          if (BigInt(fromBlock) > chain.head) {
            return refuse(-32602, "fromBlock after head");
          }
          const created = toHex(++filterIds);
          filters.set(created, BigInt(fromBlock));
          return reply(created);
        }
        case "eth_getFilterChanges": {
          const from = filters.get(filterId);
          if (from === undefined) {
            return unknownFilter();
          }
          polls++;
          filters.set(filterId, chain.head + 1n);
          return reply(
            [...chain.logs]
              .filter(([block]) => block >= from && block <= chain.head)
              .flatMap(([, logs]) => logs),
          );
        }
        case "eth_uninstallFilter":
          return setTimeout(
            () => (filters.delete(filterId) ? reply(true) : unknownFilter()),
            uninstallDelayMs,
          );
        case "eth_getLogs": {
          const range = params?.[0] as { fromBlock: Hex; toBlock: Hex };
          const [from, to] = [BigInt(range.fromBlock), BigInt(range.toBlock)];
          if (maxRange !== undefined && to - from + 1n > maxRange) {
            return refuse(-32602, `exceed maximum block range: ${maxRange}`);
          }
          return reply(
            [...chain.logs]
              .filter(([block]) => block >= from && block <= to)
              .flatMap(([, logs]) => logs),
          );
        }
        default:
          return reply(null);
      }
    });
  });
  return {
    port: (wss.address() as AddressInfo).port,
    filters,
    newFilters,
    /**
     * Polls answered from a live filter. A watcher sends its next poll only
     * after it has handled the previous answer.
     */
    polls: () => polls,
    openSockets: () =>
      [...wss.clients].filter((c) => c.readyState === c.OPEN).length,
    close: async () => {
      wss.clients.forEach((c) => c.terminate());
      wss.close();
      await once(wss, "close");
    },
  };
};

/** Accepts and drops every connection, counting the attempts. */
const startDeadPort = async (port: number) => {
  let attempts = 0;
  const server = createServer((socket) => {
    attempts++;
    socket.destroy();
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    attempts: () => attempts,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
};

/** A node at block 11 with one log there, watched for Foo from block 10. */
const startWatched = async ({
  noLogs,
  ...options
}: { refuseFilters?: boolean; maxRange?: bigint; noLogs?: boolean } = {}) => {
  const chain: Chain = {
    head: 11n,
    logs: new Map(noLogs ? [] : [[11n, [logAt(11n)]]]),
  };
  const node = await startNode({ chain, ...options });
  const { client, close } = createWebSocketClient({
    chain: foundry,
    url: `ws://127.0.0.1:${node.port}`,
    reconnectDelayMs: DELAY_MS,
  });
  const delivered: string[] = [];
  const unwatch = getContract({ abi, address, client }).watchEvent.Foo(
    {},
    {
      fromBlock: 10n,
      pollingInterval: 20,
      onLogs: (logs) =>
        delivered.push(
          ...logs.map((l) => `${l.blockNumber}:${l.blockHash}:${l.logIndex}`),
        ),
    },
  );
  return {
    chain,
    node,
    delivered,
    stop: () => {
      unwatch();
      close();
    },
  };
};
const idOf = (log: ReturnType<typeof logAt>) =>
  `${BigInt(log.blockNumber)}:${log.blockHash}:${BigInt(log.logIndex)}`;

/**
 * Resolves once the watcher has handled an answer the node computed after
 * this call: it sends a poll only after handling the previous answer.
 */
const afterAPoll = async (node: { polls: () => number }) => {
  const seen = node.polls();
  await vi.waitFor(() => expect(node.polls()).toBeGreaterThan(seen + 1));
};

describe("L1 WebSocket client", () => {
  it("rides out an outage past viem's reconnect budget: one attempt per delay, one socket after", async () => {
    let node = await startNode();
    const { port } = node;
    const { client, close } = createWebSocketClient({
      chain: foundry,
      url: `ws://127.0.0.1:${port}`,
      reconnectDelayMs: DELAY_MS,
      reportIntervalMs: 200,
    });
    const blockNumber = () =>
      client.request({ method: "eth_blockNumber" }, { retryCount: 0 });
    await expect(blockNumber()).resolves.toBe("0x64");

    await node.close();
    const deadPort = await startDeadPort(port);
    const outageStart = Date.now();
    let failed = 0;
    await blockNumber().catch(() => failed++);
    expect(lines).toEqual([
      expect.stringMatching(/^L1 WebSocket unavailable /),
    ]);

    // Eight callers every 5 ms: far more requests than connection attempts.
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (Date.now() - outageStart < 1_000) {
          await blockNumber().catch(() => failed++);
          await sleep(5);
        }
      }),
    );
    await deadPort.close();
    const outageMs = Date.now() - outageStart;
    expect(deadPort.attempts()).toBeGreaterThanOrEqual(outageMs / DELAY_MS / 2);
    expect(deadPort.attempts()).toBeLessThanOrEqual(outageMs / DELAY_MS + 1);

    node = await startNode({ port, handshakeDelayMs: 30 });
    await sleep(DELAY_MS);
    // Callers arriving during the handshake share its one socket.
    const results = await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        await sleep(i * 3);
        return blockNumber();
      }),
    );
    expect(results).toEqual(Array(8).fill("0x64"));
    expect(node.openSockets()).toBe(1);

    // First failure at once, periodic counts, one recovery line; none dropped.
    const [, ...reports] = lines;
    expect(reports.length).toBeGreaterThanOrEqual(3);
    expect(reports.at(-1)).toMatch(/^L1 WebSocket reconnected after /);
    const counted = reports.map((line) =>
      Number(/failed requests since the last report: (\d+)$/.exec(line)?.[1]),
    );
    expect(1 + counted.reduce((sum, n) => sum + n, 0)).toBe(failed);

    close();
    await node.close();
  });

  it("restarts a watcher at its last delivered block without delivering it again, whether the node lost or kept its filters", async () => {
    const chain: Chain = { head: 11n, logs: new Map([[11n, [logAt(11n)]]]) };
    let node = await startNode({ chain });
    const { port } = node;
    const { client, close } = createWebSocketClient({
      chain: foundry,
      url: `ws://127.0.0.1:${port}`,
      reconnectDelayMs: DELAY_MS,
    });
    const delivered: bigint[] = [];
    const errors: Error[] = [];
    const unwatch = getContract({ abi, address, client }).watchEvent.Foo(
      {},
      {
        fromBlock: 10n,
        pollingInterval: 20,
        onLogs: (logs) => delivered.push(...logs.map((l) => l.blockNumber)),
        onError: (error) => errors.push(error),
      },
    );
    await vi.waitFor(() => expect(delivered).toEqual([11n]));

    // A restarted node has no filters; viem alone would re-create the filter
    // from block 10 and deliver block 11 again.
    await node.close();
    await sleep(300);
    node = await startNode({ port, chain });
    await vi.waitFor(() => expect(node.newFilters).toEqual([11n]), {
      timeout: 3_000,
    });
    await sleep(150);
    expect(delivered).toEqual([11n]);

    // A network blip leaves the filters in place, so the superseded poll loop
    // reads block 13 from its old filter before that filter is uninstalled.
    const { filters } = node;
    await node.close();
    chain.head = 13n;
    chain.logs.set(13n, [logAt(13n)]);
    await sleep(300);
    node = await startNode({ port, chain, filters, uninstallDelayMs: 100 });
    await vi.waitFor(() => expect(delivered).toEqual([11n, 13n]), {
      timeout: 3_000,
    });
    await sleep(150);
    expect(delivered).toEqual([11n, 13n]);
    expect(node.newFilters).toEqual([11n]);
    expect(errors).toEqual([]);

    unwatch();
    close();
    await node.close();
  });

  it("re-creates a lost filter at the last delivered block, delivering only its undelivered logs", async () => {
    const { chain, node, delivered, stop } = await startWatched();
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // The node loses the filter on an open socket.
      const sameBlock = { ...logAt(11n), logIndex: "0x1" };
      node.filters.clear();
      chain.head = 13n;
      chain.logs.set(11n, [logAt(11n), sameBlock]);
      chain.logs.set(13n, [logAt(13n)]);
      await vi.waitFor(() => expect(node.newFilters).toEqual([10n, 11n]));
      const all = [logAt(11n), sameBlock, logAt(13n)].map(idOf);
      await vi.waitFor(() => expect(delivered).toEqual(all));
      await afterAPoll(node);
      expect(delivered).toEqual(all);
      expect(node.openSockets()).toBe(1);
    } finally {
      stop();
      await node.close();
    }
  });

  it("judges every log of one answer against the position before it, whatever their order", async () => {
    const { chain, node, delivered, stop } = await startWatched();
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // The re-created filter answers with block 12 before block 11.
      node.filters.clear();
      chain.head = 12n;
      chain.logs = new Map([
        [12n, [logAt(12n)]],
        [11n, [logAt(11n)]],
      ]);
      const both = [logAt(11n), logAt(12n)].map(idOf);
      await vi.waitFor(() => expect(delivered).toEqual(both));
      await afterAPoll(node);
      expect(delivered).toEqual(both);
    } finally {
      stop();
      await node.close();
    }
  });

  it("delivers the log of a block that replaced the last delivered one while the filter was lost", async () => {
    const { chain, node, delivered, stop } = await startWatched();
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // Block 11 is replaced before the head moves on.
      const replacement = {
        ...logAt(11n),
        blockHash: pad("0x11bb", { size: 32 }),
      };
      node.filters.clear();
      chain.logs.set(11n, [replacement]);
      await vi.waitFor(() => expect(node.newFilters).toEqual([10n, 11n]));
      const both = [logAt(11n), replacement].map(idOf);
      await vi.waitFor(() => expect(delivered).toEqual(both));
      await afterAPoll(node);
      expect(delivered).toEqual(both);
    } finally {
      stop();
      await node.close();
    }
  });

  it("keeps its filter when the finalized block is the last delivered one", async () => {
    const { chain, delivered, stop, node: first } = await startWatched();
    let node = first;
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // A reconnect where the finalized block is the last delivered one.
      await node.close();
      chain.head = 12n;
      chain.finalized = 11n;
      chain.logs.set(12n, [logAt(12n)]);
      node = await startNode({ port: node.port, chain });
      // A node that reports only logs mined after a filter's creation would
      // lose block 12 with a second filter.
      const both = [logAt(11n), logAt(12n)].map(idOf);
      await vi.waitFor(() => expect(delivered).toEqual(both));
      await afterAPoll(node);
      await afterAPoll(node);
      expect(node.newFilters).toEqual([11n]);
      expect(delivered).toEqual(both);
    } finally {
      stop();
      await node.close();
    }
  });

  it("re-creates a lost filter at its start block while only a removal arrived", async () => {
    const { chain, node, delivered, stop } = await startWatched({
      noLogs: true,
    });
    try {
      await vi.waitFor(() => expect(node.newFilters).toEqual([10n]));
      await afterAPoll(node);

      chain.logs.set(11n, [logAt(11n, true)]);
      for (const id of node.filters.keys()) {
        node.filters.set(id, 11n);
      }
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      chain.logs.delete(11n);

      node.filters.clear();
      await vi.waitFor(() => expect(node.newFilters).toEqual([10n, 10n]));
    } finally {
      stop();
      await node.close();
    }
  });

  it("restarts after the finalized block when nothing above it was delivered", async () => {
    const { chain, delivered, stop, node: first } = await startWatched();
    let node = first;
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      await node.close();
      chain.head = 13n;
      chain.finalized = 12n;
      node = await startNode({ port: node.port, chain });
      await vi.waitFor(() => expect(node.newFilters.at(-1)).toBe(13n));
      await afterAPoll(node);

      chain.logs.set(13n, [logAt(13n)]);
      for (const id of node.filters.keys()) {
        node.filters.set(id, 13n);
      }
      const both = [logAt(11n), logAt(13n)].map(idOf);
      await vi.waitFor(() => expect(delivered).toEqual(both));
    } finally {
      stop();
      await node.close();
    }
  });

  it("keeps its filter after a removal above the finalized block", async () => {
    const { chain, delivered, stop, node: first } = await startWatched();
    let node = first;
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // Only a removal names block 15; nothing was delivered above block 11.
      chain.logs.set(15n, [logAt(15n, true)]);
      chain.head = 15n;
      await vi.waitFor(() => expect(delivered).toHaveLength(2));

      // A reconnect where the finalized block lies between the two.
      await node.close();
      chain.logs.delete(15n);
      chain.finalized = 13n;
      node = await startNode({ port: node.port, chain });
      await afterAPoll(node);
      await afterAPoll(node);
      expect(node.newFilters).toEqual([11n]);
    } finally {
      stop();
      await node.close();
    }
  });

  it("delivers a restored log listed after its removal in one answer", async () => {
    const { chain, node, delivered, stop } = await startWatched();
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // Block 11 leaves the chain and comes back between two polls.
      chain.logs.set(11n, [logAt(11n, true), logAt(11n)]);
      for (const id of node.filters.keys()) {
        node.filters.set(id, 11n);
      }
      await vi.waitFor(() => expect(delivered).toHaveLength(3));
      await afterAPoll(node);
      expect(delivered).toEqual(Array(3).fill(idOf(logAt(11n))));
    } finally {
      stop();
      await node.close();
    }
  });

  it("delivers a log restored after it was added and removed in one answer", async () => {
    const { chain, node, delivered, stop } = await startWatched();
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      // Block 12 joins the chain and leaves it between two polls.
      chain.logs.set(12n, [logAt(12n), logAt(12n, true)]);
      chain.head = 12n;
      await vi.waitFor(() => expect(delivered).toHaveLength(3));
      await afterAPoll(node);

      // It comes back, and the filter, rewound here, reports it again.
      chain.logs.set(12n, [logAt(12n)]);
      for (const id of node.filters.keys()) {
        node.filters.set(id, 12n);
      }
      await vi.waitFor(() => expect(delivered).toHaveLength(4));
      await afterAPoll(node);
      expect(delivered.slice(1)).toEqual(Array(3).fill(idOf(logAt(12n))));
    } finally {
      stop();
      await node.close();
    }
  });

  it("resumes the eth_getLogs fallback after a reconnect at the block after the last delivered one", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    const options = { refuseFilters: true, maxRange: 2n };
    const { chain, delivered, stop, node: first } = await startWatched(options);
    let node = first;
    try {
      await vi.waitFor(() => expect(delivered).toEqual([idOf(logAt(11n))]));

      await node.close();
      chain.head = 13n;
      chain.logs.set(12n, [logAt(12n)]);
      chain.logs.set(13n, [logAt(13n)]);
      // Past viem's block-number cache time while the node is down.
      await vi.advanceTimersByTimeAsync(4_000);
      node = await startNode({ port: node.port, chain, ...options });
      const all = [11n, 12n, 13n].map((block) => idOf(logAt(block)));
      await vi.waitFor(() => expect(delivered).toEqual(all), {
        timeout: 3_000,
      });
    } finally {
      stop();
      await node.close();
      vi.useRealTimers();
    }
  });
});
