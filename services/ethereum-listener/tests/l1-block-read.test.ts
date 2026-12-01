import { once } from "node:events";
import { type IncomingMessage, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import { loadFixture } from "@chicmoz/test-harness";
import { type IBackOffOptions } from "exponential-backoff";
import { type Hash, pad, toHex } from "viem";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const seam = vi.hoisted(() => {
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  // Small enough for a test to evict an entry.
  vi.stubEnv("BLOCK_TIMESTAMP_CACHE_MAX_ENTRIES", "2");
  return {
    published: [] as { topic: string; payload: Record<string, unknown> }[],
    warnings: [] as string[],
    errors: [] as string[],
    retryPolicies: [] as Partial<IBackOffOptions>[],
  };
});

// The retry pauses shrink to 1, 2 and 4 ms so these tests run on the real
// clock: a fake one would also move viem's own request timeout.
vi.mock("exponential-backoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("exponential-backoff")>();
  return {
    ...actual,
    backOff: <T>(
      request: () => Promise<T>,
      options: Partial<IBackOffOptions> = {},
    ) => {
      seam.retryPolicies.push(options);
      return actual.backOff(request, { ...options, startingDelay: 1 });
    },
  };
});
vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: (topic: string, payload: Record<string, unknown>) => {
    seam.published.push({ topic, payload });
    return Promise.resolve();
  },
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  generateSvc: () => ({}),
  getDb: () => {
    throw new Error("no database in this test");
  },
}));
vi.mock("../src/logger.js", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      seam.warnings.push(message);
    },
    error: (message: string) => {
      seam.errors.push(message);
    },
  },
}));

type Reply = { status?: number; body: Record<string, unknown> };
type Read = { method: string; params: unknown[] };

// Block reads are cached by hash for the module, so every read names a block
// no earlier test, or earlier run of a test, has read.
let lastBlock = 100n;
const freshBlock = () => ++lastBlock;

const block = (n: bigint) => ({
  hash: pad(toHex(n), { size: 32 }),
  timestamp: 1_700_000_000n + n,
});

/**
 * JSON-RPC over HTTP. eth_getBlockByHash gives each hash's scripted answers
 * in turn, then the block; eth_getLogs gives `logs`.
 */
const startNode = async () => {
  const reads: Read[] = [];
  const scripts = new Map<Hash, (read: number) => Reply | undefined>();
  const logs: Record<string, unknown>[] = [];
  const answer = ({ method, params }: Read): Reply => {
    if (method === "eth_getLogs") {
      return { body: { result: logs } };
    }
    if (method !== "eth_getBlockByHash") {
      return {
        body: { error: { code: -32601, message: `unexpected ${method}` } },
      };
    }
    const hash = params[0] as Hash;
    const read = reads.filter((r) => r.params[0] === hash).length;
    return (
      scripts.get(hash)?.(read) ?? {
        body: {
          result: { hash, timestamp: toHex(block(BigInt(hash)).timestamp) },
        },
      }
    );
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
      const { id, method, params } = JSON.parse(raw) as Read & { id: number };
      const { status = 200, body } = answer({ method, params });
      reads.push({ method, params });
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    reads,
    scripts,
    logs,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
};

// How a node without the block answers its read.
const MISSING = {
  "error -32000": (hash: Hash): Reply => ({
    body: {
      error: { code: -32000, message: `block not found with hash ${hash}` },
    },
  }),
  "result null": (): Reply => ({ body: { result: null } }),
};

const rpcError = (code: number): Reply => ({
  body: { error: { code, message: `error ${code}` } },
});

const recorded = loadFixture(
  "testnet",
  "l1-log",
  "checkpoint-proposed-33600",
).data;
const proof = loadFixture("testnet", "l1-log", "proof-verified-33608").data.log;
// A recorded log as viem decodes it, moved to block `n`; `as never` at each
// callback drops only the callbacks' per-event typing.
const proposalAt = (n: bigint, checkpointNumber: bigint) => ({
  ...recorded.log,
  blockNumber: n,
  blockHash: block(n).hash,
  args: { ...recorded.log.args, checkpointNumber },
});

// In the path and query of the client's URL; no log line may repeat it.
const URL_MARKER = "url-marker-5c1e";

let node: Awaited<ReturnType<typeof startNode>>;
let rpcUrl: string;
let client: typeof import("../src/network-client/client/index.js");
let callbacks: typeof import("../src/network-client/contracts/callbacks/index.js");
let cache: typeof import("../src/network-client/client/cached-block-timestamps.js");
let contracts: typeof import("../src/network-client/contracts/utils.js");

beforeAll(async () => {
  node = await startNode();
  rpcUrl = `http://127.0.0.1:${node.port}/${URL_MARKER}?key=${URL_MARKER}`;
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", rpcUrl);
  // Imported after the stub: the environment is read at import.
  client = await import("../src/network-client/client/index.js");
  callbacks = await import(
    "../src/network-client/contracts/callbacks/index.js"
  );
  cache = await import(
    "../src/network-client/client/cached-block-timestamps.js"
  );
  contracts = await import("../src/network-client/contracts/utils.js");
  client.initClient();
});
afterEach(() => {
  node.reads.splice(0);
  node.logs.splice(0);
  node.scripts.clear();
  seam.published.splice(0);
  seam.warnings.splice(0);
  seam.errors.splice(0);
});
afterAll(async () => {
  await node.close();
  vi.unstubAllEnvs();
});

const live = {
  isFinalized: false,
  updateHeight: () => undefined,
  storeHeight: () => Promise.resolve(),
};

const publishedOf = (eventType: string) =>
  seam.published
    .filter(({ topic }) => topic.endsWith(`__${eventType}`))
    .map(({ payload }) => [payload.l2BlockNumber, payload.l1BlockTimestamp]);

const blockReads = () =>
  node.reads.filter(({ method }) => method.startsWith("eth_getBlockBy"));

describe("L1 event block timestamp", () => {
  // Catches a timestamp that is read from the chain although the node put it
  // on the log, or a field that viem's log decoding drops.
  it("a log read through viem with the node's blockTimestamp is published with it and no block read", async () => {
    const { log, blockTimestamp } = recorded;
    node.logs.push({
      address: log.address,
      topics: log.topics,
      data: log.data,
      blockNumber: toHex(log.blockNumber),
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      transactionIndex: toHex(log.transactionIndex),
      logIndex: toHex(log.logIndex),
      removed: false,
      blockTimestamp: toHex(blockTimestamp),
    });
    const rollup = contracts.getTypedContract(
      RollupAbi,
      log.address as Hash,
      client.getPublicHttpClient(),
    );
    const logs = await rollup.getEvents.CheckpointProposed(
      {},
      { fromBlock: log.blockNumber, toBlock: log.blockNumber },
    );

    await callbacks.l2BlockProposedEventCallbacks(live).onLogs(logs);

    expect(publishedOf("L1_L2_BLOCK_PROPOSED_EVENT")).toEqual([
      ["33600", Number(blockTimestamp) * 1000],
    ]);
    expect(blockReads()).toEqual([]);
  });

  // Catches a read that gives up on the first answer without the block: the
  // watcher has moved past the batch, so that log and every later one of the
  // batch go unpublished until the finalized poller reads them again.
  it.each(Object.entries(MISSING).map(([shape, reply]) => ({ shape, reply })))(
    "a live batch whose first block is missing once ($shape) is published in full, read by hash",
    async ({ reply }) => {
      const [first, second] = [freshBlock(), freshBlock()];
      node.scripts.set(block(first).hash, (read) =>
        read === 0 ? reply(block(first).hash) : undefined,
      );
      const { onLogs, onError } = callbacks.l2BlockProposedEventCallbacks(live);

      // As the watcher wires its callbacks (watch-events.ts).
      await onLogs([
        proposalAt(first, 33600n),
        proposalAt(second, 33601n),
      ] as never).catch(onError);

      expect(seam.errors).toEqual([]);
      expect(publishedOf("L1_L2_BLOCK_PROPOSED_EVENT")).toEqual([
        ["33600", Number(block(first).timestamp) * 1000],
        ["33601", Number(block(second).timestamp) * 1000],
      ]);
      expect(blockReads()).toEqual(
        [first, first, second].map((n) => ({
          method: "eth_getBlockByHash",
          params: [block(n).hash, false],
        })),
      );
    },
  );

  // Catches a retry that swallows the failure or never gives up, and a log
  // line that repeats the client's URL, from viem's message or the node's.
  it("a live log whose block is never found reaches the watcher's onError after 4 reads, logged without the URL", async () => {
    const n = freshBlock();
    const { hash } = block(n);
    node.scripts.set(hash, () => ({
      body: {
        error: {
          code: -32000,
          message: `block not found with hash ${hash} (served at ${rpcUrl})`,
        },
      },
    }));
    const { onLogs, onError } = callbacks.l2ProofVerifiedEventCallbacks(live);

    await onLogs([
      { ...proof, blockNumber: n, blockHash: hash },
    ] as never).catch(onError);

    expect(seam.published).toEqual([]);
    expect(blockReads()).toHaveLength(4);
    expect(seam.retryPolicies.at(-1)).toMatchObject({
      numOfAttempts: 4,
      startingDelay: 1_000,
    });
    const lines = [...seam.warnings, ...seam.errors];
    expect(seam.warnings).toHaveLength(3);
    expect(seam.errors).toHaveLength(1);
    for (const line of lines) {
      expect(line).not.toContain(URL_MARKER);
      expect(line).toContain(`block not found with hash ${hash}`);
      expect(line).toContain(`eth_getBlockByHash(${hash}, false)`);
    }
  });

  // Catches viem's retry stacked under the wrapper's, and a retry of an answer
  // that another request would not change.
  it.each([
    { answer: "error -32603", requests: 4, reply: rpcError(-32603) },
    { answer: "error -32005", requests: 1, reply: rpcError(-32005) },
    { answer: "error -32004", requests: 1, reply: rpcError(-32004) },
    { answer: "HTTP 503", requests: 4, reply: { status: 503, body: {} } },
    { answer: "HTTP 404", requests: 1, reply: { status: 404, body: {} } },
  ])(
    "a block read answered with $answer every time costs $requests requests",
    async ({ reply, requests }) => {
      const n = freshBlock();
      node.scripts.set(block(n).hash, () => reply);

      await expect(
        client.getBlockTimestamp({ blockHash: block(n).hash, blockNumber: n }),
      ).rejects.toThrow();

      expect(blockReads()).toHaveLength(requests);
    },
  );

  // Catches a read that keeps retrying however long its requests take.
  it("a block read whose requests take 10 s each makes none more than 20 s after the first", async () => {
    const n = freshBlock();
    const { hash } = block(n);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      node.scripts.set(hash, () => {
        vi.setSystemTime(Date.now() + 10_000);
        return MISSING["error -32000"](hash);
      });

      await expect(
        client.getBlockTimestamp({ blockHash: hash, blockNumber: n }),
      ).rejects.toThrow();

      // The third would start at 22 s.
      expect(blockReads()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Catches a log timestamp taken as milliseconds, or one before Ethereum's
  // first block, instead of reading the block.
  it.each(["0x2540be400", "0x0"])(
    "a log whose blockTimestamp is %s is published with its block's time, read by hash",
    async (blockTimestamp) => {
      const n = freshBlock();

      await callbacks
        .l2BlockProposedEventCallbacks(live)
        .onLogs([{ ...proposalAt(n, 33600n), blockTimestamp }] as never);

      expect(publishedOf("L1_L2_BLOCK_PROPOSED_EVENT")).toEqual([
        ["33600", Number(block(n).timestamp) * 1000],
      ]);
      expect(blockReads()).toHaveLength(1);
    },
  );

  // Catches a block time no Date can hold, cached and handed on as a number
  // the event's validation later refuses.
  it("a block read whose timestamp is past any representable date rejects and is not cached", async () => {
    const n = freshBlock();
    const { hash } = block(n);
    node.scripts.set(hash, () => ({
      body: { result: { hash, timestamp: "0xffffffffffff" } },
    }));
    const read = () =>
      client.getBlockTimestamp({ blockHash: hash, blockNumber: n });

    await expect(read()).rejects.toThrow();
    await expect(read()).rejects.toThrow();

    expect(blockReads()).toHaveLength(2);
  });

  // Catches a failed read that deletes the entry which replaced it after an eviction.
  it("a failed read does not evict the entry that replaced it", async () => {
    const [evicted, other, newer] = [
      freshBlock(),
      freshBlock(),
      freshBlock(),
    ].map((n) => block(n).hash);
    let fail: (error: Error) => void = () => undefined;
    const failing = cache.getCachedBlockTimestamp(
      evicted,
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const found = () => Promise.resolve(1_700_000_000_000);
    await cache.getCachedBlockTimestamp(other, found);
    await cache.getCachedBlockTimestamp(newer, found); // evicts `evicted`
    await cache.getCachedBlockTimestamp(evicted, found);
    fail(new Error("read failed"));
    await expect(failing).rejects.toThrow("read failed");

    const reread = vi.fn(found);
    await cache.getCachedBlockTimestamp(evicted, reread);
    expect(reread).not.toHaveBeenCalled();
  });
});
