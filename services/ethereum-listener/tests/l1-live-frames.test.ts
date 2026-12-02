import { once } from "node:events";
import { readFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { GovernanceAbi, RegistryAbi } from "@aztec-foundation/l1-artifacts";
import { canonicalJson } from "@chicmoz/test-harness";
import { getL1NetworkId, l2NetworkIdSchema } from "@chicmoz-pkg/types";
import {
  type Hex,
  encodeFunctionResult,
  getAddress,
  pad,
  parseAbi,
  toFunctionSelector,
  toHex,
} from "viem";
import { sepolia } from "viem/chains";
import { afterAll, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { z } from "zod";

const seam = vi.hoisted(() => ({
  contracts: {} as Record<string, string>,
  published: [] as { topic: string; payload: unknown }[],
  errors: [] as string[],
}));

vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: (topic: string, payload: unknown) => {
    seam.published.push({ topic, payload: structuredClone(payload) });
    return Promise.resolve();
  },
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
vi.mock("@chicmoz-pkg/postgres-helper", async () => {
  const { getTableName } = await import("drizzle-orm");
  type Table = Parameters<typeof getTableName>[0];
  return {
    generateSvc: () => ({}),
    getDb: () => ({
      select: () => ({
        from: (table: Table) => ({
          where: () => ({
            limit: () =>
              Promise.resolve(
                getTableName(table) === "l1ContractAddresses"
                  ? [{ addresses: seam.contracts }]
                  : [],
              ),
          }),
        }),
      }),
      insert: () => ({
        values: () => ({ onConflictDoUpdate: () => Promise.resolve() }),
      }),
    }),
  };
});
vi.mock("../src/logger.js", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: string) => {
      seam.errors.push(message);
    },
  },
}));

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const hex = z
  .string()
  .regex(/^0x[\da-fA-F]*$/)
  .transform((value) => value as Hex);
const corpusSchema = z.strictObject({
  about: z.string(),
  chainId: z.literal(sepolia.id),
  contracts: z.record(z.string(), hex),
  logs: z.array(
    z.strictObject({
      route: z.string(),
      source: z.string().regex(/^(Recorded|Constructed): /),
      log: z.strictObject({
        address: hex,
        topics: z.array(hex).min(1).max(4),
        data: hex,
        blockNumber: hex,
        blockHash: hex,
        blockTimestamp: hex.optional(),
        transactionHash: hex,
        transactionIndex: hex,
        logIndex: hex,
        removed: z.boolean(),
      }),
    }),
  ),
  blockTimestamps: z.record(z.string(), hex),
  transactionSenders: z.record(z.string(), hex),
});
type RawLog = z.infer<typeof corpusSchema>["logs"][number]["log"];

const corpus = corpusSchema.parse(
  JSON.parse(
    readFileSync(
      new URL("fixtures/l1-live-logs.json", import.meta.url),
      "utf8",
    ),
  ),
);

// The L2 network whose L1 chain the corpus was recorded on.
const L2_NETWORK = l2NetworkIdSchema.options.find(
  (id) => getL1NetworkId(id) === "ETH_SEPOLIA",
);
if (L2_NETWORK === undefined) {
  throw new Error("no L2 network settles on the corpus chain");
}

const position = (log: RawLog) => [
  BigInt(log.blockNumber),
  BigInt(log.logIndex),
];
const byPosition = (a: RawLog, b: RawLog) => {
  const [[blockA, indexA], [blockB, indexB]] = [position(a), position(b)];
  return blockA === blockB ? Number(indexA - indexB) : Number(blockA - blockB);
};
const blocks = corpus.logs.map(({ log }) => BigInt(log.blockNumber));
const FIRST_BLOCK = blocks.reduce((a, b) => (a < b ? a : b));
const LAST_BLOCK = blocks.reduce((a, b) => (a > b ? a : b));

// Constructed: what the governance contract, a proposal's payload and the
// registry answer, the same for every proposal and block.
const governance = getAddress(corpus.contracts.governanceAddress);
const governanceProposer = getAddress(
  corpus.contracts.governanceProposerAddress,
);
const timing = {
  votingDelay: 60n,
  votingDuration: 3_600n,
  executionDelay: 60n,
  gracePeriod: 3_600n,
  quorum: 10n ** 17n,
  requiredYeaMargin: 4n * 10n ** 16n,
  minimumVotes: 10n ** 24n,
};
const payloadAbi = parseAbi([
  "function getURI() view returns (string)",
  "function getOriginalPayload() view returns (address)",
]);
const CALLS = new Map<Hex, Hex>([
  [
    toFunctionSelector("getGovernance()"),
    encodeFunctionResult({
      abi: RegistryAbi,
      functionName: "getGovernance",
      result: governance,
    }),
  ],
  [
    toFunctionSelector("governanceProposer()"),
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "governanceProposer",
      result: governanceProposer,
    }),
  ],
  [
    toFunctionSelector("getProposal(uint256)"),
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "getProposal",
      result: {
        config: timing,
        cachedState: 0, // Pending
        // Proposal 8's payload and creation time, as recorded.
        payload: getAddress("0x5e9d4e98a9258951fcbbe644d6cbf122845f93be"),
        proposer: governanceProposer,
        creation: 1_792_668_936n,
        summedBallot: { yea: 2n * 10n ** 24n, nay: 10n ** 23n },
      },
    }),
  ],
  [
    toFunctionSelector("getProposalState(uint256)"),
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "getProposalState",
      result: 1, // Active
    }),
  ],
  [
    toFunctionSelector("totalPowerAt(uint256)"),
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "totalPowerAt",
      result: 10n ** 27n,
    }),
  ],
  [
    toFunctionSelector("getConfiguration()"),
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "getConfiguration",
      result: {
        proposeConfig: { lockDelay: 86_400n, lockAmount: 10n ** 25n },
        ...timing,
      },
    }),
  ],
  [
    toFunctionSelector("getURI()"),
    encodeFunctionResult({
      abi: payloadAbi,
      functionName: "getURI",
      result: "https://example.com/payload.md",
    }),
  ],
  [
    toFunctionSelector("getOriginalPayload()"),
    encodeFunctionResult({
      abi: payloadAbi,
      functionName: "getOriginalPayload",
      result: getAddress(`0x${"11".repeat(20)}`),
    }),
  ],
]);

type Filter = {
  address?: Hex | Hex[] | null;
  topics?: (Hex | Hex[] | null)[];
  fromBlock: Hex;
  toBlock: Hex;
};
type Reply = { result: unknown } | { error: { code: number; message: string } };

const anyOf = <T>(
  wanted: T | T[] | null | undefined,
  matches: (one: T) => boolean,
) =>
  wanted === null ||
  wanted === undefined ||
  (Array.isArray(wanted) ? wanted : [wanted]).some(matches);

const inFilter = (log: RawLog, filter: Filter) =>
  BigInt(log.blockNumber) >= BigInt(filter.fromBlock) &&
  BigInt(log.blockNumber) <= BigInt(filter.toBlock) &&
  anyOf(
    filter.address,
    (address) => address.toLowerCase() === log.address.toLowerCase(),
  ) &&
  (filter.topics ?? []).every((wanted, i) =>
    anyOf(wanted, (topic) => topic === log.topics[i]),
  );

/**
 * The corpus chain over JSON-RPC, on HTTP and WebSocket at one port: logs by
 * filter, timestamps and senders by hash, contract reads by selector. It keeps
 * no filters, as many public endpoints do.
 */
const startNode = async ({
  finalized,
  head,
}: {
  finalized: bigint;
  head: bigint;
}) => {
  const unanswered: string[] = [];
  const stats = { served: 0, inFlight: 0 };
  const filtersRefused: Filter[] = [];
  const logReads: Filter[] = [];
  const answer = (method: string, params: unknown[] = []): Reply => {
    const [first] = params;
    switch (method) {
      case "eth_chainId":
        return { result: toHex(corpus.chainId) };
      case "eth_blockNumber":
        return { result: toHex(head) };
      case "eth_getBlockByNumber": {
        const n = first === "finalized" ? finalized : BigInt(first as Hex);
        return { result: { number: toHex(n), hash: pad(toHex(n)) } };
      }
      case "eth_getBlockByHash": {
        const timestamp = corpus.blockTimestamps[first as Hex];
        if (timestamp === undefined) {
          unanswered.push(`${method} ${String(first)}`);
        }
        return {
          result: timestamp === undefined ? null : { hash: first, timestamp },
        };
      }
      case "eth_getTransactionByHash": {
        const from = corpus.transactionSenders[first as Hex];
        if (from === undefined) {
          unanswered.push(`${method} ${String(first)}`);
        }
        return { result: from === undefined ? null : { hash: first, from } };
      }
      case "eth_call": {
        const { to, data } = first as { to: Hex; data: Hex };
        const result = CALLS.get(data.slice(0, 10) as Hex);
        if (result === undefined) {
          unanswered.push(`${method} ${to} ${data.slice(0, 10)}`);
          return { error: { code: -32000, message: "execution reverted" } };
        }
        return { result };
      }
      case "eth_newFilter":
        filtersRefused.push(first as Filter);
        return { error: { code: -32601, message: "method not supported" } };
      case "eth_getLogs": {
        const filter = first as Filter;
        logReads.push(filter);
        return {
          result: corpus.logs
            .map(({ log }) => log)
            .filter((log) => inFilter(log, filter))
            .sort(byPosition),
        };
      }
      default:
        return { error: { code: -32601, message: `unexpected ${method}` } };
    }
  };
  const reply = (raw: string) => {
    const { id, method, params } = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    stats.served++;
    return JSON.stringify({ jsonrpc: "2.0", id, ...answer(method, params) });
  };
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString();
  };
  const server = createServer((req, res) => {
    stats.inFlight++;
    void readBody(req).then((raw) => {
      res.setHeader("content-type", "application/json");
      res.end(reply(raw));
      stats.inFlight--;
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (data) => socket.send(reply(String(data))));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    head,
    unanswered,
    filtersRefused,
    logReads,
    /** Resolves once `done` holds and nothing was served or published for one check. */
    idle: async (done: () => boolean) => {
      let last = "";
      await vi.waitFor(
        () => {
          const now = `${stats.served}/${seam.published.length}`;
          const quiet = now === last && stats.inFlight === 0;
          last = now;
          if (!quiet || !done()) {
            throw new Error("the live path is still reading or publishing");
          }
        },
        { timeout: 20_000, interval: 200 },
      );
    },
    close: async () => {
      wss.clients.forEach((client) => client.terminate());
      wss.close();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
};

// A frame names its log by block and transaction hash, and by log index when it carries one.
const sourceOf = (payload: Record<string, unknown>) => {
  const matches = corpus.logs.filter(
    ({ log }) =>
      log.blockHash === payload.l1BlockHash &&
      log.transactionHash === payload.l1TransactionHash &&
      (payload.l1LogIndex === undefined ||
        payload.l1LogIndex === Number(log.logIndex)),
  );
  if (matches.length !== 1) {
    throw new Error(
      `a frame matches ${matches.length} corpus logs: ${canonicalJson(payload)}`,
    );
  }
  return matches[0].log;
};

const framesByLog = () => {
  const frames = new Map<RawLog, { event: string; payload: unknown }[]>();
  for (const { topic, payload } of seam.published) {
    const log = sourceOf(payload as Record<string, unknown>);
    frames.set(log, [
      ...(frames.get(log) ?? []),
      { event: topic.slice(topic.lastIndexOf("__") + 2), payload },
    ]);
  }
  return corpus.logs
    .map(({ route, log }) => ({ route, log }))
    .sort((a, b) => byPosition(a.log, b.log))
    .map(({ route, log }) => ({
      at: `${position(log).join(":")} ${route}`,
      frames: frames.get(log) ?? [],
    }));
};

type Node = Awaited<ReturnType<typeof startNode>>;

/** Runs the live path against `node` until it has published all it will. */
const runLivePath = async (node: Node) => {
  vi.stubEnv("ETHEREUM_WS_RPC_URL", `ws://127.0.0.1:${node.port}`);
  // Imported after the stubs: the environment is read at import.
  const { initClient } = await import("../src/network-client/client/index.js");
  const { startContractWatchers } = await import(
    "../src/network-client/contracts/index.js"
  );
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ["setTimeout", "clearTimeout", "Date"],
  });
  initClient();
  const unwatch = await startContractWatchers();
  // viem's polling interval: each watcher's first poll asks for a filter, its second reads logs.
  await vi.advanceTimersByTimeAsync(4_000);
  const key = ({ address, topics }: Filter) =>
    JSON.stringify([address, topics]);
  await node.idle(() => {
    const readToHead = new Set(
      node.logReads
        .filter(({ toBlock }) => BigInt(toBlock) >= node.head)
        .map(key),
    );
    return (
      node.filtersRefused.length > 0 &&
      node.filtersRefused.every((filter) => readToHead.has(key(filter)))
    );
  });
  unwatch();
  vi.useRealTimers();
};

it("the live path publishes the committed frames for one log of every route", async () => {
  // From the block after the finalized one to the block after the last log.
  const node = await startNode({
    finalized: FIRST_BLOCK - 1n,
    head: LAST_BLOCK + 1n,
  });
  seam.contracts = corpus.contracts;
  vi.stubEnv("L2_NETWORK_ID", L2_NETWORK);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", `http://127.0.0.1:${node.port}`);
  await runLivePath(node);
  await node.close();

  expect({ unanswered: node.unanswered, errors: seam.errors }).toEqual({
    unanswered: [],
    errors: [],
  });
  await expect(canonicalJson(framesByLog())).toMatchFileSnapshot(
    "__snapshots__/l1-live-frames.json.snap",
  );
}, 30_000);
