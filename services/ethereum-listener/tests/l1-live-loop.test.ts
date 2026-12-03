import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { GovernanceAbi, RegistryAbi } from "@aztec-foundation/l1-artifacts";
import {
  type Hex,
  HttpRequestError,
  TimeoutError,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  pad,
  parseAbi,
  toFunctionSelector,
  toHex,
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

type Payload = Record<string, unknown>;

const seam = vi.hoisted(() => ({
  published: [] as { topic: string; payload: Record<string, unknown> }[],
  /** Replaces the bus's answer to a publish, which is accepted otherwise. */
  publish: undefined as
    | ((topic: string, payload: Record<string, unknown>) => Promise<void>)
    | undefined,
  publishCalls: 0,
  lines: [] as { level: string; line: string }[],
  /** The stored contract addresses, or none. */
  addresses: undefined as unknown,
}));

vi.mock("@chicmoz-pkg/message-bus", async (importOriginal) => ({
  MessageSerializationError: (
    await importOriginal<typeof import("@chicmoz-pkg/message-bus")>()
  ).MessageSerializationError,
  publishMessage: async (topic: string, payload: Payload) => {
    seam.publishCalls++;
    await seam.publish?.(topic, payload);
    seam.published.push({ topic, payload });
  },
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  generateSvc: () => ({}),
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve(
              seam.addresses === undefined
                ? []
                : [{ addresses: seam.addresses }],
            ),
        }),
      }),
    }),
  }),
}));
vi.mock("../src/logger.js", () => {
  const log = (level: string) => (line: unknown) => {
    seam.lines.push({ level, line: String(line) });
  };
  return {
    logger: {
      debug: log("debug"),
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
    },
  };
});

type RawLog = {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  blockTimestamp?: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  removed: boolean;
};

const corpus = JSON.parse(
  readFileSync(new URL("fixtures/l1-live-logs.json", import.meta.url), "utf8"),
) as {
  chainId: number;
  contracts: Record<string, Hex>;
  logs: { name: string; log: RawLog }[];
  transactionSenders: Record<string, Hex>;
};
const { contracts } = corpus;

// Kept before any test fakes the clock.
const realSetTimeout = setTimeout;
const CLOCK_MS = Date.UTC(2026, 11, 1);
const BLOCK_SECONDS = toHex(CLOCK_MS / 1000 - 60);

/** The corpus log `name`, moved to `block` at `logIndex`. */
const logAt = (
  name: string,
  block: bigint,
  logIndex: number,
  changes: Partial<RawLog> = {},
): RawLog => {
  const entry = corpus.logs.find((logged) => logged.name === name);
  if (!entry) {
    throw new Error(`no corpus log ${name}`);
  }
  return {
    ...entry.log,
    blockNumber: toHex(block),
    blockHash: pad(toHex(block)),
    blockTimestamp: BLOCK_SECONDS,
    logIndex: toHex(logIndex),
    ...changes,
  };
};

type Reply =
  | {
      status?: number;
      headers?: Record<string, string>;
      body: Record<string, unknown>;
    }
  | "hang"
  | "hold";
type Request = { method: string; params: unknown[] };

/**
 * An L1 node over HTTP JSON-RPC. eth_getLogs answers every log of `logs` in
 * the range asked, in the order given and whatever the filter, as a node that
 * cannot be trusted might. `script` may answer any request first; "hang"
 * sends the headers and never the body, and "hold" sends nothing until the
 * test calls the request's entry in `held`.
 */
const startNode = async () => {
  const chain = {
    chainId: corpus.chainId,
    head: 1_000n,
    finalized: 900n,
    logs: [] as RawLog[],
  };
  const requests: Request[] = [];
  const hanging: ServerResponse[] = [];
  const held: (() => void)[] = [];
  /** Responses the client closed before the node ended them. */
  let cut = 0;
  let script: (request: Request) => Reply | undefined = () => undefined;
  const call = (to: string, data: string): Reply => {
    const result =
      to.toLowerCase() === contracts.registryAddress &&
      data === toFunctionSelector("getGovernance()")
        ? encodeFunctionResult({
            abi: RegistryAbi,
            functionName: "getGovernance",
            result: getAddress(contracts.governanceAddress),
          })
        : to.toLowerCase() === contracts.governanceAddress &&
            data === toFunctionSelector("governanceProposer()")
          ? encodeFunctionResult({
              abi: GovernanceAbi,
              functionName: "governanceProposer",
              result: getAddress(contracts.governanceProposerAddress),
            })
          : undefined;
    return result === undefined
      ? { body: { error: { code: 3, message: "execution reverted" } } }
      : { body: { result } };
  };
  const answer = (request: Request): Reply =>
    script(request) ?? standardAnswer(request);
  const standardAnswer = (request: Request): Reply => {
    const [first] = request.params as [Record<string, string>];
    switch (request.method) {
      case "eth_chainId":
        return { body: { result: toHex(chain.chainId) } };
      case "eth_blockNumber":
        return { body: { result: toHex(chain.head) } };
      case "eth_getBlockByNumber":
        return {
          body: {
            result: {
              number: toHex(chain.finalized),
              hash: pad(toHex(chain.finalized)),
            },
          },
        };
      case "eth_getLogs":
        return {
          body: {
            result: chain.logs.filter(
              ({ blockNumber }) =>
                BigInt(blockNumber) >= BigInt(first.fromBlock) &&
                BigInt(blockNumber) <= BigInt(first.toBlock),
            ),
          },
        };
      case "eth_getTransactionByHash":
        return {
          body: {
            result: {
              hash: first,
              from: corpus.transactionSenders[first as unknown as string],
            },
          },
        };
      case "eth_call":
        return call(first.to, first.data);
      default:
        return {
          body: { error: { code: -32601, message: `no ${request.method}` } },
        };
    }
  };
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString();
  };
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const {
        id,
        method,
        params = [],
      } = JSON.parse(raw) as Request & {
        id: number;
      };
      requests.push({ method, params });
      res.on("close", () => {
        if (!res.writableEnded) {
          cut++;
        }
      });
      const send = (reply: Reply) => {
        if (reply === "hang") {
          res.writeHead(200, { "content-type": "application/json" });
          res.flushHeaders();
          hanging.push(res);
        } else if (reply === "hold") {
          held.push(() => send(standardAnswer({ method, params })));
        } else {
          res.writeHead(reply.status ?? 200, {
            ...reply.headers,
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply.body }));
        }
      };
      send(answer({ method, params }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    chain,
    requests,
    hanging,
    held,
    cut: () => cut,
    script: (next: typeof script) => {
      script = next;
    },
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
};
type Node = Awaited<ReturnType<typeof startNode>>;

const LOOP_METHODS = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getLogs",
]);
const loopReads = (node: Node) =>
  node.requests
    .filter(({ method }) => LOOP_METHODS.has(method))
    .map(({ method }) => method);
const rangesRead = (node: Node) =>
  node.requests
    .filter(({ method }) => method === "eth_getLogs")
    .map(({ params: [filter] }) => {
      const { fromBlock, toBlock } = filter as Record<string, Hex>;
      return [BigInt(fromBlock), BigInt(toBlock)];
    });
const delivered = () =>
  seam.published.map(({ topic, payload }) =>
    [
      topic.split("__")[1],
      payload.eventName,
      `${String(payload.l1BlockNumber)}:${String(payload.l1LogIndex ?? "-")}`,
    ]
      .filter((part) => part !== undefined)
      .join(" "),
  );
const linesOf = (level: string, pattern = /./) =>
  seam.lines
    .filter((entry) => entry.level === level && pattern.test(entry.line))
    .map(({ line }) => line);

// Real time, within each test's own limit below.
const UNTIL_MS = 20_000;
const until = async (done: () => boolean, what: string) => {
  const start = performance.now();
  while (!done()) {
    if (performance.now() - start > UNTIL_MS) {
      throw new Error(`gave up waiting for ${what}`);
    }
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
};
/**
 * Moves the fake clock 100 ms at a time, `maxMs` at most, until `done`, so a
 * request in flight meanwhile stays far from its 10 s deadline.
 */
const stepUntil = async (done: () => boolean, what: string, maxMs: number) => {
  const start = performance.now();
  const startAt = Date.now();
  while (!done()) {
    if (performance.now() - start > UNTIL_MS || Date.now() - startAt >= maxMs) {
      throw new Error(`gave up waiting for ${what}`);
    }
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
};

let node: Node | undefined;
let service: typeof import("../src/svcs/events-watcher/index.js") | undefined;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

/**
 * A fresh service on a fresh node, its environment, or the environment `env`
 * gives for the node's URL, read at import.
 */
const load = async (
  env:
    | Record<string, string>
    | ((nodeUrl: string) => Record<string, string>) = {},
) => {
  vi.resetModules();
  node = await startNode();
  vi.useFakeTimers({
    now: CLOCK_MS,
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", node.url);
  for (const [name, value] of Object.entries(
    typeof env === "function" ? env(node.url) : env,
  )) {
    vi.stubEnv(name, value);
  }
  seam.addresses = contracts;
  const { initClient } = await import("../src/network-client/client/index.js");
  service = await import("../src/svcs/events-watcher/index.js");
  initClient();
  return { node, service };
};

const status = () => {
  const current = service?.getLiveLoopStatus();
  if (!current) {
    throw new Error("the loop has not started");
  }
  return current;
};
const waiting = () => service?.getLiveLoopStatus()?.nextPollAt !== undefined;
/** Waits for the poll under way to end; resolves the delay before the next. */
const pollEnded = async () => {
  await until(waiting, "the poll to end");
  return (status().nextPollAt ?? 0) - Date.now();
};
/** Runs the next poll; resolves the delay before the one after it. */
const nextPoll = async () => {
  await vi.advanceTimersByTimeAsync(await pollEnded());
  return pollEnded();
};
/** Starts the loop and runs its first poll; resolves the delay before the next. */
const startLoop = async () => {
  await service!.ensureStarted();
  return nextPoll();
};

afterEach(async () => {
  process.off("unhandledRejection", onUnhandled);
  unhandled.splice(0);
  if (service) {
    const stopping = service.eventsWatcherService.shutdown();
    await vi.advanceTimersByTimeAsync(10_000);
    await stopping;
  }
  service = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  node?.hanging.forEach((res) => res.destroy());
  await node?.close();
  node = undefined;
  seam.published.splice(0);
  seam.publish = undefined;
  seam.publishCalls = 0;
  seam.lines.splice(0);
  seam.addresses = undefined;
});

describe("live L1 event loop", { timeout: 2 * UNTIL_MS }, () => {
  // Catches a request per event or contract, a log routed by a case-sensitive
  // address or to the wrong handler, delivery out of order, and a WebSocket
  // still dialed.
  it("one range read delivers the logs of five contracts, each to its handler, in block and log order", async () => {
    let dials = 0;
    const socket = createTcpServer((connection) => {
      dials++;
      connection.destroy();
    });
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const webSocketUrl = `ws://127.0.0.1:${(socket.address() as AddressInfo).port}/ws-marker-3b7`;
    const { node } = await load({ ETHEREUM_WS_RPC_URL: webSocketUrl });
    const B = node.chain.finalized + 5n;
    node.chain.head = B + 2n;
    // Answered newest first.
    node.chain.logs = [
      logAt("governance.GovernanceProposerUpdated", B + 1n, 6),
      logAt("registry.CanonicalRollupUpdated", B + 1n, 5),
      // As recorded, the rollup's address not lower-cased.
      logAt("rollup.CheckpointInvalidated", B + 1n, 2),
      logAt("feeJuicePortal.DepositToAztecPublic", B + 1n, 0),
      logAt("feeJuicePortal.FeesDistributed", B, 9),
      logAt("rollup.CheckpointProposed", B, 7),
      logAt("governanceProposer.SignalCast", B, 3),
    ];

    await startLoop();

    expect(delivered()).toEqual([
      `L1_GOVERNANCE_SIGNAL_CAST_EVENT ${B}:3`,
      `L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`,
      `L1_GENERIC_CONTRACT_EVENT FeesDistributed ${B}:9`,
      `L1_FEE_JUICE_PORTAL_DEPOSIT_EVENT ${B + 1n}:0`,
      `L1_GENERIC_CONTRACT_EVENT CheckpointInvalidated ${B + 1n}:2`,
      `L1_GENERIC_CONTRACT_EVENT CanonicalRollupUpdated ${B + 1n}:5`,
      `L1_GOVERNANCE_PROPOSER_UPDATED_EVENT ${B + 1n}:6`,
    ]);
    const invalidated = seam.published.find(
      ({ payload }) => payload.eventName === "CheckpointInvalidated",
    );
    expect(invalidated?.payload.l1ContractAddress).toBe(
      logAt("rollup.CheckpointInvalidated", B, 0).address,
    );
    expect(loopReads(node)).toEqual([
      "eth_chainId",
      "eth_blockNumber",
      "eth_getBlockByNumber",
      "eth_getLogs",
    ]);
    const [{ params }] = node.requests.filter(
      ({ method }) => method === "eth_getLogs",
    );
    const { fromBlock, toBlock, address, topics } = params[0] as {
      fromBlock: Hex;
      toBlock: Hex;
      address: string[];
      topics: string[][];
    };
    // From the block after the finalized one to the block behind the head.
    expect([BigInt(fromBlock), BigInt(toBlock)]).toEqual([
      node.chain.finalized + 1n,
      B + 1n,
    ]);
    expect([...address].sort()).toEqual(
      [
        contracts.rollupAddress,
        contracts.registryAddress,
        contracts.feeJuicePortalAddress,
        contracts.governanceAddress,
        contracts.governanceProposerAddress,
      ].sort(),
    );
    expect(topics).toHaveLength(1);
    expect(new Set(topics[0]).size).toBe(21);

    // A later poll reads the head and only the blocks after the last one read.
    node.requests.splice(0);
    node.chain.head = B + 3n;
    await nextPoll();
    expect(loopReads(node)).toEqual(["eth_blockNumber", "eth_getLogs"]);
    expect(rangesRead(node)).toEqual([[B + 2n, B + 2n]]);

    expect(dials).toBe(0);
    expect(linesOf("warn", /ETHEREUM_WS_RPC_URL/)).toHaveLength(1);
    expect(seam.lines.map(({ line }) => line).join("\n")).not.toContain(
      "ws-marker-3b7",
    );
    socket.close();
  });

  // Catches a log delivered while its block is the head, which a reorg of
  // one block replaces, and a log delivered twice.
  it("a block's events wait until a block follows it, then are delivered once", async () => {
    const { node } = await load();
    const B = node.chain.finalized + 3n;
    node.chain.head = B;
    node.chain.logs = [logAt("rollup.CheckpointProposed", B, 7)];

    await startLoop();
    expect(delivered()).toEqual([]);

    node.chain.head = B + 1n;
    await nextPoll();
    await nextPoll();
    expect(delivered()).toEqual([`L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`]);
  });

  // Catches a live frame for a finalized block, one range across a long
  // outage, and a line per failed poll.
  it("after an outage it resumes after the finalized block, in ranges of 100 blocks a second apart, with one line when it fails and one when it recovers", async () => {
    const { node } = await load();
    expect(await startLoop()).toBe(12_000);
    node.script(({ method }) =>
      method === "eth_blockNumber" ? { status: 503, body: {} } : undefined,
    );
    expect(await nextPoll()).toBe(12_000);
    expect(await nextPoll()).toBe(24_000);
    expect(await nextPoll()).toBe(48_000);

    node.chain.head += 300n;
    node.chain.finalized = node.chain.head - 250n;
    const F = node.chain.finalized;
    node.chain.logs = [
      logAt("rollup.CheckpointProposed", F, 7),
      logAt("rollup.CheckpointProposed", F + 1n, 7),
      logAt("rollup.CheckpointProposed", node.chain.head - 1n, 7),
    ];
    node.requests.splice(0);
    node.script(() => undefined);
    expect(await nextPoll()).toBe(1_000);
    expect(await nextPoll()).toBe(1_000);
    expect(await nextPoll()).toBe(12_000);

    expect(rangesRead(node)).toEqual([
      [F + 1n, F + 100n],
      [F + 101n, F + 200n],
      [F + 201n, F + 249n],
    ]);
    expect(delivered()).toEqual([
      `L1_L2_BLOCK_PROPOSED_EVENT ${F + 1n}:-`,
      `L1_L2_BLOCK_PROPOSED_EVENT ${node.chain.head - 1n}:-`,
    ]);
    expect(linesOf("error")).toEqual([
      expect.stringMatching(/^L1 live event poll failed \(HTTP status 503: /),
    ]);
    expect(linesOf("info", /L1 live event poll recovered/)).toEqual([
      expect.stringMatching(/failures since the last report: 2$/),
    ]);
  });

  describe("a head below the last block handled", () => {
    // Catches one answer from a node far ahead, or on another chain, stopping
    // live delivery without a word.
    it("more than 32 blocks below for 3 polls in a row, it starts the loop again after the finalized block, with one line", async () => {
      const { node } = await load();
      const { head, finalized } = node.chain;
      node.chain.head = 25_000_000n;
      node.chain.finalized = 24_999_900n;
      await startLoop();
      expect(status().cursor).toBe(24_999_999n);

      node.chain.head = head;
      node.chain.finalized = finalized;
      node.chain.logs = [logAt("rollup.CheckpointProposed", finalized + 1n, 7)];
      node.requests.splice(0);
      await nextPoll();
      await nextPoll();
      expect(status().cursor).toBe(24_999_999n);
      expect(rangesRead(node)).toEqual([]);
      await nextPoll();
      await nextPoll();
      expect(rangesRead(node)).toEqual([[finalized + 1n, head - 1n]]);
      expect(delivered()).toEqual([
        `L1_L2_BLOCK_PROPOSED_EVENT ${finalized + 1n}:-`,
      ]);
      expect(linesOf("error")).toEqual([
        `L1 live events: the head has been more than 32 blocks below block 24999999, the last handled, for 3 polls, and is ${head}; starting again after the finalized block`,
      ]);
    });

    // Catches a reset on one lagging node's head, which republishes the
    // unfinalized blocks each time a balancer turns to it.
    it("40 blocks below every other poll, as from a balancer over two nodes, it republishes nothing and starts nothing again", async () => {
      const { node } = await load();
      const { head, finalized } = node.chain;
      node.chain.logs = [logAt("rollup.CheckpointProposed", finalized + 1n, 7)];
      await startLoop();
      for (let poll = 0; poll < 8; poll++) {
        node.chain.head = poll % 2 === 0 ? head - 40n : head;
        await nextPoll();
      }

      expect(rangesRead(node)).toEqual([[finalized + 1n, head - 1n]]);
      expect(delivered()).toHaveLength(1);
      expect(status().cursor).toBe(head - 1n);
      expect(linesOf("error")).toEqual([]);
    });

    // Catches a node a few blocks behind the others treated as one far ahead.
    it("1 to 32 blocks below, it keeps the loop where it was however long it lasts", async () => {
      const { node } = await load();
      const { head, finalized } = node.chain;
      await startLoop();
      for (const below of [1n, 16n, 32n]) {
        node.chain.head = head - 1n - below;
        for (let poll = 0; poll < 3; poll++) {
          await nextPoll();
        }
      }
      expect(status().cursor).toBe(head - 1n);

      node.chain.head = head + 1n;
      await nextPoll();
      expect(rangesRead(node)).toEqual([
        [finalized + 1n, head - 1n],
        [head, head],
      ]);
      expect(linesOf("error")).toEqual([]);
    });

    // Catches a cursor moved before the finalized block it moves to passed
    // its check.
    it("a start again whose finalized block fails its check leaves the cursor where it was", async () => {
      const { node } = await load();
      const { head } = node.chain;
      await startLoop();
      node.chain.head = head - 100n;
      // Above that head.
      node.chain.finalized = head - 50n;
      for (let poll = 0; poll < 3; poll++) {
        await nextPoll();
      }

      expect(status().cursor).toBe(head - 1n);
      expect(linesOf("error")).toEqual([
        expect.stringMatching(/^L1 live event poll failed \(invalid answer: /),
      ]);
    });

    // Catches a start again that keeps the failures of the logs it reads
    // again, so a log that had failed is skipped at its first failure after it.
    it("after a start again, a log that had failed twice is skipped only at its third failure after it", async () => {
      const { node } = await load();
      const { head, finalized } = node.chain;
      const B = finalized + 1n;
      node.chain.head = B + 2n;
      // Its proposal read reverts.
      node.chain.logs = [logAt("governance.VoteCast", B, 1)];
      await startLoop();
      await nextPoll();
      expect(status().failingLogs).toBe(1);

      node.chain.head = B - 100n;
      node.chain.finalized = B - 110n;
      for (let poll = 0; poll < 3; poll++) {
        await nextPoll();
      }
      expect(linesOf("error", /starting again/)).toHaveLength(1);
      expect(status().failingLogs).toBe(0);

      node.chain.head = head;
      node.chain.finalized = finalized;
      await nextPoll();
      await nextPoll();
      expect(status().cursor).toBe(finalized);
      expect(linesOf("error", /skipped/)).toEqual([]);
      await nextPoll();
      expect(linesOf("error", /skipped/)).toHaveLength(1);
    });

    // Catches far-below polls apart from each other counted as in a row, which
    // republishes the unfinalized blocks on lagging answers alone.
    it.each([
      { read: "head", method: "eth_blockNumber" },
      { read: "finalized block", method: "eth_getBlockByNumber" },
    ])(
      "after a third poll whose $read read fails, it starts again only at the third far-below poll after it",
      async ({ method }) => {
        const { node } = await load();
        const { head } = node.chain;
        await startLoop();
        node.chain.head = head - 100n;
        await nextPoll();
        await nextPoll();
        node.script((request) =>
          request.method === method ? { status: 503, body: {} } : undefined,
        );
        await nextPoll();
        node.script(() => undefined);
        await nextPoll();
        await nextPoll();
        expect(status().cursor).toBe(head - 1n);
        expect(linesOf("error")).toEqual([
          expect.stringMatching(/^L1 live event poll failed \(HTTP status 503: /),
        ]);

        await nextPoll();
        expect(linesOf("error", /starting again/)).toHaveLength(1);
      },
    );
  });

  describe("failures", () => {
    // Catches a range lost to an L1 read that failed, viem's retry stacked on
    // the loop's, and a retry without a pause.
    it("a log read that fails four polls holds the range, one request each, 12, 24, 48 and 60 s apart, then delivers it once", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 1n;
      node.chain.logs = [logAt("rollup.CheckpointProposed", B, 7)];
      node.script(({ method }) =>
        method === "eth_getLogs" ? { status: 503, body: {} } : undefined,
      );

      const delays = [await startLoop()];
      for (let i = 0; i < 3; i++) {
        delays.push(await nextPoll());
      }
      expect(delays).toEqual([12_000, 24_000, 48_000, 60_000]);
      expect(rangesRead(node)).toEqual(Array(4).fill([B, B]));
      expect(delivered()).toEqual([]);
      expect(status().cursor).toBe(node.chain.finalized);

      node.script(() => undefined);
      await nextPoll();
      await nextPoll();
      expect(delivered()).toEqual([`L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`]);
    });

    // Catches a publish failure counted against the log, so a long broker
    // outage would skip logs that were never at fault.
    it("while the broker is down for 5 minutes the loop holds, skips nothing and delivers every log after", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 2n;
      node.chain.logs = [
        logAt("rollup.CheckpointProposed", B, 7),
        logAt("governanceProposer.SignalCast", B + 1n, 3),
      ];
      seam.publish = () => Promise.reject(new Error("broker down"));

      let elapsed = await startLoop();
      while (elapsed < 300_000) {
        elapsed += await nextPoll();
      }
      expect(delivered()).toEqual([]);
      expect(seam.publishCalls).toBeGreaterThan(3);

      seam.publish = undefined;
      await nextPoll();
      expect(delivered()).toEqual([
        `L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`,
        `L1_GOVERNANCE_SIGNAL_CAST_EVENT ${B + 1n}:3`,
      ]);
      expect(linesOf("error", /skipped/)).toEqual([]);
    });

    // Catches one log that fails for good stalling every route behind it.
    it("a handler that reverts and a frame that cannot be serialized are each skipped at their third poll with one line; the logs around them are delivered once", async () => {
      const { node } = await load();
      // The class the service's own publish path tells apart.
      const { MessageSerializationError } = await import(
        "@chicmoz-pkg/message-bus"
      );
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 5n;
      node.chain.logs = [
        logAt("rollup.CheckpointProposed", B, 7),
        // Its proposal read reverts.
        logAt("governance.VoteCast", B + 1n, 1),
        logAt("governanceProposer.SignalCast", B + 2n, 3),
        logAt("governanceProposer.PayloadSubmitted", B + 3n, 5),
        logAt("governanceProposer.PayloadSubmittable", B + 4n, 4),
      ];
      seam.publish = (topic) =>
        topic.endsWith("L1_GOVERNANCE_PAYLOAD_SUBMITTED_EVENT")
          ? Promise.reject(
              new MessageSerializationError(topic, {
                cause: new Error("cannot convert"),
              }),
            )
          : Promise.resolve();

      await startLoop();
      for (let poll = 2; poll <= 5; poll++) {
        await nextPoll();
      }

      expect(delivered()).toEqual([
        `L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`,
        `L1_GOVERNANCE_SIGNAL_CAST_EVENT ${B + 2n}:3`,
        `L1_GOVERNANCE_PAYLOAD_SUBMITTABLE_EVENT ${B + 4n}:4`,
      ]);
      expect(linesOf("error", /skipped/)).toEqual([
        expect.stringContaining(
          `governance VoteCast in L1 block ${B + 1n}, log 1 skipped after 3 failed polls`,
        ),
        expect.stringContaining(
          `governanceProposer PayloadSubmitted in L1 block ${B + 3n}, log 5 skipped after 3 failed polls`,
        ),
      ]);
      expect(status().cursor).toBe(B + 4n);
    });

    // Catches failures kept for logs the loop has moved past, which grow
    // without end while handlers fail in blocks that finality then passes.
    it("a log whose handler fails is forgotten once the finalized block passes it", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 10n;
      // Each one's proposal read reverts.
      node.chain.logs = [0n, 1n, 2n, 3n, 4n].map((k) =>
        logAt("governance.VoteCast", B + k, 1),
      );

      await startLoop();
      for (const k of [0n, 1n, 2n, 3n]) {
        node.chain.finalized = B + k;
        await nextPoll();
      }
      expect(status().cursor).toBe(B + 3n);
      expect(status().failingLogs).toBe(1);
    });

    // Catches a read whose body stalls after its headers holding the loop
    // without end: viem's own timeout stops at the headers.
    it("a handler read whose body stalls after its headers is cut at 10 s, and the log is skipped at its third poll before the next log is delivered", async () => {
      process.on("unhandledRejection", onUnhandled);
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 2n;
      node.chain.logs = [
        // Without its block's time, so its handler reads the block.
        logAt("rollup.CheckpointProposed", B, 7, { blockTimestamp: undefined }),
        logAt("governanceProposer.SignalCast", B + 1n, 3),
      ];
      node.script(({ method }) =>
        method === "eth_getBlockByHash" ? "hang" : undefined,
      );
      let fetches = 0;
      let blockReadHeaders = 0;
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
        fetches++;
        const response = realFetch(...args);
        if (String(args[1]?.body).includes("eth_getBlockByHash")) {
          void response.then(
            () => blockReadHeaders++,
            () => undefined,
          );
        }
        return response;
      });
      let stalls = 0;
      // Once the client has the headers, only a deadline on the body ends it.
      const stalled = async () => {
        stalls++;
        await until(
          () => blockReadHeaders === stalls,
          `the headers of stalled read ${stalls}`,
        );
        await vi.advanceTimersByTimeAsync(10_000);
      };

      await service!.ensureStarted();
      await vi.advanceTimersByTimeAsync(0);
      for (let poll = 1; poll <= 3; poll++) {
        // The block read tries twice, 1 s apart, within its 20 s budget.
        await stalled();
        const issued = fetches;
        await stepUntil(() => fetches > issued, "the second block read", 2_000);
        await stalled();
        const delayMs = await pollEnded();
        if (poll < 3) {
          await vi.advanceTimersByTimeAsync(delayMs);
        }
      }

      expect(delivered()).toEqual([
        `L1_GOVERNANCE_SIGNAL_CAST_EVENT ${B + 1n}:3`,
      ]);
      expect(linesOf("error", /skipped/)).toEqual([
        expect.stringContaining(
          `rollup CheckpointProposed in L1 block ${B}, log 7 skipped after 3 failed polls`,
        ),
      ]);
      await until(() => node.cut() === 6, "every stalled read to be closed");
      expect(unhandled).toEqual([]);
    });
  });

  describe("start", () => {
    // Catches a start that never runs again once the contracts were missing.
    it("a start that failed for want of the contracts is tried again by the next call", async () => {
      const { node } = await load();
      seam.addresses = undefined;
      await expect(service!.ensureStarted()).rejects.toThrow(
        "L1 contracts not initialized",
      );
      seam.addresses = contracts;
      await startLoop();
      expect(loopReads(node)).toContain("eth_getLogs");
    });

    // Catches a poll interval that NaN, a tiny value or one past a timer's
    // limit would turn into a spin, and an endpoint other than an http URL
    // accepted, or echoed by the refusal: it may hold a key.
    it.each([
      [
        "L1_LIVE_POLL_INTERVAL_MS",
        "abc",
        /L1_LIVE_POLL_INTERVAL_MS is refused/,
      ],
      [
        "L1_LIVE_POLL_INTERVAL_MS",
        "500",
        /L1_LIVE_POLL_INTERVAL_MS is refused/,
      ],
      [
        "L1_LIVE_POLL_INTERVAL_MS",
        "600001",
        /L1_LIVE_POLL_INTERVAL_MS is refused/,
      ],
      [
        "L1_LIVE_POLL_INTERVAL_MS",
        "2147483648",
        /L1_LIVE_POLL_INTERVAL_MS is refused/,
      ],
      [
        "ETHEREUM_HTTP_RPC_URL",
        "wss://user:key-marker-9d1@rpc.example/key-marker-9d1",
        /ETHEREUM_HTTP_RPC_URL is refused/,
      ],
      [
        "ETHEREUM_ALCHEMY_HTTP_URL",
        "wss://user:key-marker-9d1@rpc.example/key-marker-9d1",
        /ETHEREUM_ALCHEMY_HTTP_URL is refused/,
      ],
    ])("%s=%s refuses the start", async (name, value, refusal) => {
      vi.resetModules();
      vi.stubEnv("L2_NETWORK_ID", "TESTNET");
      vi.stubEnv(name, value);
      const error: unknown = await import("../src/environment.js").catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(refusal);
      expect((error as Error).message).not.toContain(value);
    });

    // Catches a loop that reads a chain other than its network's.
    it.each([
      { network: "TESTNET", stops: true },
      { network: "SANDBOX", stops: false },
    ])(
      "a node on another chain stops the loop on $network: $stops",
      async ({ network, stops }) => {
        const { node } = await load({ L2_NETWORK_ID: network });
        node.chain.chainId = 1;
        await service!.ensureStarted();
        if (stops) {
          await vi.advanceTimersByTimeAsync(0);
          await until(() => status().stopped, "the loop to stop");
          expect(loopReads(node)).toEqual(["eth_chainId"]);
          expect(linesOf("error", /chain 1, not 11155111/)).toHaveLength(1);
        } else {
          await nextPoll();
          expect(loopReads(node)).toContain("eth_getLogs");
          expect(linesOf("warn", /chain 1, not 31337/)).toHaveLength(1);
        }
      },
    );
  });

  describe("bounds", () => {
    // Catches a shutdown that waits on a stuck publish, or lets the next
    // handler or a publish start after it.
    it("shutdown during a publish that hangs returns after 10 s, and no handler or publish starts after it", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 2n;
      node.chain.logs = [
        logAt("rollup.CheckpointProposed", B, 7),
        // Its handler reads the transaction's sender before it publishes.
        logAt("feeJuicePortal.DepositToAztecPublic", B + 1n, 0),
      ];
      let release = (): void => undefined;
      seam.publish = () =>
        new Promise<void>((resolve) => {
          release = resolve;
        });
      await service!.ensureStarted();
      await vi.advanceTimersByTimeAsync(0);
      await until(() => seam.publishCalls === 1, "the first publish");
      const requests = node.requests.length;

      let stopped = false;
      const stopping = service!.eventsWatcherService.shutdown().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(stopped).toBe(true);
      // The poll is still under way: its watchdog must end with the stop.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(linesOf("error", /still running/)).toEqual([]);

      release();
      await new Promise((resolve) => realSetTimeout(resolve, 50));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(node.requests).toHaveLength(requests);
      expect(seam.publishCalls).toBe(1);
      seam.publish = undefined;
      const bus = await import("../src/svcs/message-bus/index.js");
      await expect(
        bus.publishMessage("L1_L2_BLOCK_PROPOSED_EVENT", {} as never),
      ).rejects.toBeInstanceOf(bus.PublishError);
      expect(seam.publishCalls).toBe(1);
    });

    // Catches a shutdown that waits out the pause after a failed poll.
    it("shutdown during the pause after a failed poll returns at once, and no poll follows", async () => {
      const { node } = await load();
      node.script(({ method }) =>
        method === "eth_chainId" ? { status: 503, body: {} } : undefined,
      );
      expect(await startLoop()).toBe(12_000);
      const requests = node.requests.length;

      await service!.eventsWatcherService.shutdown();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(node.requests).toHaveLength(requests);
    });

    // Catches a poll bound only by each read's own deadline, a read it gives
    // up on left open, and that read's rejection ending the process (it runs
    // with --unhandled-rejections=strict).
    it("reads that each answer within their own 10 s still end the poll at 30 s, and the read it gives up on is closed at its own deadline", async () => {
      process.on("unhandledRejection", onUnhandled);
      const { node } = await load();
      node.chain.head = node.chain.finalized + 2n;
      await service!.ensureStarted();
      node.script(({ method }) =>
        LOOP_METHODS.has(method) ? "hold" : undefined,
      );
      await vi.advanceTimersByTimeAsync(0);
      // The chain id, the head and the finalized block, 9.5 s each.
      for (let answered = 0; answered < 3; answered++) {
        await until(() => node.held.length === 1, `read ${answered + 1}`);
        await vi.advanceTimersByTimeAsync(9_500);
        node.held.shift()?.();
      }
      await until(() => node.held.length === 1, "the log read");

      await vi.advanceTimersByTimeAsync(1_499);
      expect(waiting()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pollEnded()).toBe(12_000);
      expect(linesOf("error")).toEqual([
        expect.stringMatching(/^L1 live event poll failed \(timeout: /),
      ]);

      expect(node.cut()).toBe(0);
      await vi.advanceTimersByTimeAsync(8_500);
      await until(() => node.cut() === 1, "the log read to be closed");
      expect(unhandled).toEqual([]);
    });

    // Catches a client whose read waits on a stalled body without end: viem's
    // own timeout stops at the headers.
    it.each(["shared", "backup"] as const)(
      "a read of the %s client whose body stalls after its headers fails at 10 s, and is closed",
      async (which) => {
        process.on("unhandledRejection", onUnhandled);
        const { node } = await load((url) => ({
          ETHEREUM_ALCHEMY_HTTP_URL: url,
        }));
        node.script(({ method }) =>
          method === "eth_blockNumber" ? "hang" : undefined,
        );
        let headers = 0;
        const realFetch = globalThis.fetch;
        vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
          const response = realFetch(...args);
          void response.then(
            () => headers++,
            () => undefined,
          );
          return response;
        });
        const clients = await import("../src/network-client/client/index.js");
        const client =
          which === "shared"
            ? clients.getPublicHttpClient()
            : clients.getPublicHttpBackupClient()!;
        let failure: unknown;
        void client
          .request({ method: "eth_blockNumber" }, { retryCount: 0 })
          .catch((error: unknown) => {
            failure = error;
          });

        await until(() => headers === 1, "the headers");
        await vi.advanceTimersByTimeAsync(9_999);
        expect(failure).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await until(() => failure !== undefined, "the read to fail");
        expect(failure).toBeInstanceOf(TimeoutError);
        await until(() => node.cut() === 1, "the read to be closed");
        expect(unhandled).toEqual([]);
      },
    );

    // Catches a stopped loop that goes on reading the node.
    it("shutdown during a read lets the poll start no other read", async () => {
      const { node } = await load();
      await service!.ensureStarted();
      node.script(({ method }) =>
        method === "eth_chainId" ? "hold" : undefined,
      );
      await vi.advanceTimersByTimeAsync(0);
      await until(() => node.held.length === 1, "the chain id read");

      const stopping = service!.eventsWatcherService.shutdown();
      node.held.shift()?.();
      await stopping;
      expect(loopReads(node)).toEqual(["eth_chainId"]);
    });

    // Catches a contract read that follows an off-chain lookup, a fetch no
    // request deadline covers.
    it("a contract read whose call reverts asking for an off-chain lookup requests nothing but the L1 node, and fails", async () => {
      const { node } = await load();
      const payload = getAddress(contracts.governanceProposerAddress);
      node.script(({ method }) =>
        method === "eth_call"
          ? {
              body: {
                error: {
                  code: 3,
                  message: "execution reverted",
                  data: encodeErrorResult({
                    abi: parseAbi([
                      "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
                    ]),
                    errorName: "OffchainLookup",
                    args: [
                      payload,
                      ["https://lookup.invalid/{sender}/{data}.json"],
                      "0x",
                      "0x12345678",
                      "0x",
                    ],
                  }),
                },
              },
            }
          : undefined,
      );
      const urls: string[] = [];
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
        const url = String(args[0]);
        urls.push(url);
        return url.startsWith(node.url)
          ? realFetch(...args)
          : Promise.reject(new Error("not the L1 node"));
      });
      const { getPublicHttpClient } = await import(
        "../src/network-client/client/index.js"
      );

      await expect(
        getPublicHttpClient().readContract({
          address: payload,
          abi: parseAbi(["function getURI() view returns (string)"]),
          functionName: "getURI",
        }),
      ).rejects.toThrow();
      expect(urls.filter((url) => !url.startsWith(node.url))).toEqual([]);
      expect(node.requests.map(({ method }) => method)).toEqual(["eth_call"]);
    });

    // Catches a node's Retry-After stretching viem's pauses between retries,
    // which would leave a handler's read without a bound.
    it("a read answered 429 with an hour's Retry-After is tried 4 times within 2 s, then fails", async () => {
      const { node } = await load();
      node.script(({ method }) =>
        method === "eth_getTransactionByHash"
          ? { status: 429, headers: { "retry-after": "3600" }, body: {} }
          : undefined,
      );
      const { getPublicHttpClient } = await import(
        "../src/network-client/client/index.js"
      );
      let failure: unknown;
      void getPublicHttpClient()
        .getTransaction({ hash: pad("0x1") })
        .catch((error: unknown) => {
          failure = error;
        });

      // Pauses of 150, 300 and 600 ms.
      await stepUntil(() => failure !== undefined, "the read to fail", 2_000);
      expect(failure).toBeInstanceOf(HttpRequestError);
      expect(
        node.requests.filter(
          ({ method }) => method === "eth_getTransactionByHash",
        ),
      ).toHaveLength(4);
    });

    // Catches a poll that hangs without a word.
    it("a publish that hangs 150 s is reported at 60 and 120 s, naming the handler and the topic", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 1n;
      node.chain.logs = [logAt("rollup.CheckpointProposed", B, 7)];
      let release = (): void => undefined;
      seam.publish = () =>
        new Promise<void>((resolve) => {
          release = resolve;
        });
      await service!.ensureStarted();
      await vi.advanceTimersByTimeAsync(0);
      await until(() => seam.publishCalls === 1, "the publish");

      await vi.advanceTimersByTimeAsync(150_000);
      expect(linesOf("error")).toEqual([
        `L1 live event poll still running after 60 s: handling rollup CheckpointProposed in L1 block ${B}, log 7, publishing to TESTNET_ETH_SEPOLIA__L1_L2_BLOCK_PROPOSED_EVENT`,
        `L1 live event poll still running after 120 s: handling rollup CheckpointProposed in L1 block ${B}, log 7, publishing to TESTNET_ETH_SEPOLIA__L1_L2_BLOCK_PROPOSED_EVENT`,
      ]);
      release();
      await pollEnded();
      expect(delivered()).toEqual([`L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`]);
    });
  });

  describe("answers", () => {
    // Catches a finalized block beyond the head taken as the cursor, which
    // would hold back every event until the head passed it.
    it("a finalized block above the head fails the poll and leaves the loop where it was", async () => {
      const { node } = await load();
      const F = node.chain.finalized;
      node.chain.finalized = 1_000_000n;
      node.chain.logs = [logAt("rollup.CheckpointProposed", F + 1n, 7)];

      expect(await startLoop()).toBe(12_000);
      expect(status().cursor).toBeUndefined();
      expect(linesOf("error")).toEqual([
        expect.stringMatching(/^L1 live event poll failed \(invalid answer: /),
      ]);

      node.chain.finalized = F;
      await nextPoll();
      expect(delivered()).toEqual([`L1_L2_BLOCK_PROPOSED_EVENT ${F + 1n}:-`]);
    });

    // Catches a broken or hostile endpoint's answer acted on in part.
    it.each([
      {
        answer: "a log outside the range asked",
        extra: (B: bigint) => logAt("governanceProposer.SignalCast", B + 5n, 3),
      },
      {
        answer: "a second hash for one block",
        extra: (B: bigint) =>
          logAt("governanceProposer.SignalCast", B, 3, {
            blockHash: pad("0xbad"),
          }),
      },
      {
        answer: "a log without its transaction hash",
        extra: (B: bigint) =>
          logAt("governanceProposer.SignalCast", B, 3, {
            transactionHash: undefined,
          }),
      },
      {
        answer: "a log without its transaction index",
        extra: (B: bigint) =>
          logAt("governanceProposer.SignalCast", B, 3, {
            transactionIndex: undefined,
          }),
      },
      {
        answer: "a log index over 2**53 - 1",
        extra: (B: bigint) =>
          logAt("governanceProposer.SignalCast", B, 3, {
            logIndex: toHex(2n ** 53n),
          }),
      },
      {
        answer: "a transaction index over 2**53 - 1",
        extra: (B: bigint) =>
          logAt("governanceProposer.SignalCast", B, 3, {
            transactionIndex: toHex(2n ** 53n),
          }),
      },
    ])(
      "an answer with $answer fails the poll and publishes nothing",
      async ({ extra }) => {
        const { node } = await load();
        const B = node.chain.finalized + 1n;
        node.chain.head = B + 1n;
        node.chain.logs = [logAt("rollup.CheckpointProposed", B, 7), extra(B)];
        node.script(({ method }) =>
          method === "eth_getLogs"
            ? { body: { result: node.chain.logs } }
            : undefined,
        );
        expect(await startLoop()).toBe(12_000);

        expect(delivered()).toEqual([]);
        expect(linesOf("error")).toEqual([
          expect.stringMatching(
            /^L1 live event poll failed \(invalid answer: /,
          ),
        ]);
      },
    );

    // Catches what the frames do not show: a field going astray, or changing
    // type, between the node's answer and a handler.
    it("a handler gets a log's checked fields only, typed as viem's log reads give them", async () => {
      await load();
      const { checkLogsAnswer } = await import(
        "../src/svcs/events-watcher/raw-logs.js"
      );
      const { buildLiveRoutes, decodeRoutedLog, routeKey } = await import(
        "../src/svcs/events-watcher/routes.js"
      );
      const { getL1Contracts } = await import(
        "../src/network-client/contracts/index.js"
      );
      const routes = buildLiveRoutes((await getL1Contracts())!);
      const handed = (raw: Record<string, unknown>) => {
        const [log] = checkLogsAnswer([raw], {
          fromBlock: 901n,
          toBlock: 901n,
        });
        const route = routes.byKey.get(routeKey(log.address, log.topics[0]));
        return decodeRoutedLog(route!, log);
      };
      // Without `removed`, which some nodes leave out.
      const raw: Partial<RawLog> = logAt("rollup.CheckpointProposed", 901n, 7, {
        transactionIndex: "0x2a",
      });
      delete raw.removed;

      expect(
        handed({ ...raw, blockTimestamp: "noon", extra: "from the node" }),
      ).toStrictEqual({
        address: raw.address,
        blockHash: raw.blockHash,
        blockNumber: 901n,
        data: raw.data,
        logIndex: 7,
        removed: false,
        topics: raw.topics,
        transactionHash: raw.transactionHash,
        transactionIndex: 42,
        args: expect.any(Object) as unknown,
        eventName: "CheckpointProposed",
      });
      expect(handed(raw).blockTimestamp).toBe(BLOCK_SECONDS);
    });

    // Catches a log the node spells in capitals skipped as one that does not
    // decode, and its fields published other than as the node sent them.
    it("a log whose hex the node spells in capitals is delivered decoded, its fields as the node sent them", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 1n;
      const log = logAt("rollup.CheckpointProposed", B, 7);
      const upper = (hex: Hex): Hex => `0x${hex.slice(2).toUpperCase()}`;
      const sent = {
        ...log,
        address: upper(log.address),
        topics: log.topics.map(upper),
        data: upper(log.data),
        blockHash: upper(log.blockHash),
        transactionHash: upper(log.transactionHash),
      };
      node.chain.logs = [sent];
      await startLoop();

      expect(delivered()).toEqual([`L1_L2_BLOCK_PROPOSED_EVENT ${B}:-`]);
      const [{ payload }] = seam.published;
      expect([
        payload.l1ContractAddress,
        payload.l1BlockHash,
        payload.l1TransactionHash,
      ]).toEqual([sent.address, sent.blockHash, sent.transactionHash]);
    });

    // Catches the node's answer overriding the event's decoding.
    it("a log answered with its own event name and arguments is published as its ABI decodes it", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 2n;
      node.chain.logs = [
        logAt("feeJuicePortal.FeesDistributed", B, 9),
        {
          ...logAt("feeJuicePortal.FeesDistributed", B + 1n, 9),
          eventName: "CheckpointProposed",
          args: { forged: "1" },
        } as RawLog,
      ];
      await startLoop();

      const published = seam.published.map(({ payload }) => ({
        eventName: payload.eventName,
        eventArgs: payload.eventArgs,
      }));
      expect(published).toHaveLength(2);
      expect(published[0].eventName).toBe("FeesDistributed");
      expect(published[1]).toEqual(published[0]);
    });

    // Catches a removed, unrouted or repeated log delivered, and a log that
    // does not decode holding back the others.
    it("removed, unrouted and repeated logs are dropped and counted, and a log that does not decode is skipped alone", async () => {
      const { node } = await load();
      const B = node.chain.finalized + 1n;
      node.chain.head = B + 2n;
      node.chain.logs = [
        logAt("rollup.CheckpointProposed", B, 7, { removed: true }),
        logAt("rollup.CheckpointProposed at the governance address", B, 8),
        logAt("governanceProposer.SignalCast", B, 3),
        logAt("governanceProposer.SignalCast", B, 3),
        // Its arguments cut off.
        logAt("feeJuicePortal.FeesDistributed", B + 1n, 1, { data: "0x" }),
        logAt("rollup.CheckpointProposed", B + 1n, 2),
      ];
      await startLoop();

      expect(delivered()).toEqual([
        `L1_GOVERNANCE_SIGNAL_CAST_EVENT ${B}:3`,
        `L1_L2_BLOCK_PROPOSED_EVENT ${B + 1n}:-`,
      ]);
      expect(linesOf("warn", /dropped/)).toEqual([
        `L1 live blocks ${B} to ${B + 1n}: dropped 1 removed, 1 unrouted and 1 repeated logs`,
      ]);
      expect(linesOf("error")).toEqual([
        expect.stringContaining(
          `feeJuicePortal FeesDistributed in L1 block ${B + 1n}, log 1 skipped: it does not decode`,
        ),
      ]);
      expect(status().cursor).toBe(B + 1n);
    });
  });
});
