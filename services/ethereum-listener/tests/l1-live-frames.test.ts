import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { GovernanceAbi, RegistryAbi } from "@aztec-foundation/l1-artifacts";
import { canonicalJson } from "@chicmoz/test-harness";
import { getL2NetworkId } from "@chicmoz-pkg/types";
import {
  type Hex,
  type PublicClient,
  type WatchContractEventParameters,
  concat,
  encodeFunctionResult,
  getAddress,
  pad,
  parseAbi,
  toFunctionSelector,
  toHex,
} from "viem";
import { sepolia } from "viem/chains";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { z } from "zod";

/** What one attempt at the test records, and what it must undo. */
const newAttempt = () => {
  const steps: (() => unknown)[] = [];
  let closing = false;
  return {
    contracts: {} as Record<string, string>,
    published: [] as { topic: string; payload: unknown }[],
    errors: [] as string[],
    heightReads: 0,
    heightWrites: 0,
    /** Set once teardown began: a watcher still starting then is never started. */
    get closing() {
      return closing;
    },
    onTeardown: (step: () => unknown) => {
      if (closing) {
        throw new Error(
          "teardown already began: a step added now would run late",
        );
      }
      steps.push(step);
    },
    /** Runs every step in reverse order, then fails with each step that failed. */
    teardown: async () => {
      closing = true;
      const failures: unknown[] = [];
      for (const step of steps.splice(0).reverse()) {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `teardown: ${failures.length} step(s) failed`,
        );
      }
    },
  };
};
type Attempt = ReturnType<typeof newAttempt>;

/**
 * A fresh copy of the service for `attempt`, its environment and mocks bound
 * to it, so a retry neither shares nor inherits another attempt's state.
 */
const loadService = (attempt: Attempt) => {
  vi.resetModules();
  attempt.onTeardown(() => vi.unstubAllEnvs());
  // Both are read at import and name every topic the snapshot pins; the
  // network id is the one whose L1 chain the corpus was recorded on.
  vi.stubEnv("KAFKA_NAMESPACE", "");
  vi.stubEnv("L2_NETWORK_ID", getL2NetworkId("ETH_SEPOLIA"));
  // The client's close and each watcher's unwatch are kept as they are made,
  // so a start that fails partway leaves nothing polling.
  vi.doMock(
    "../src/network-client/client/web-socket-client.js",
    async (importOriginal) => {
      const actual =
        await importOriginal<
          typeof import("../src/network-client/client/web-socket-client.js")
        >();
      return {
        ...actual,
        createWebSocketClient: (
          options: Parameters<typeof actual.createWebSocketClient>[0],
        ) => {
          const created = actual.createWebSocketClient(options);
          attempt.onTeardown(created.close);
          const client = {
            ...created.client,
            watchContractEvent: (parameters: WatchContractEventParameters) => {
              if (attempt.closing) {
                return () => undefined;
              }
              // viem's default interval is 4 s.
              const unwatch = created.client.watchContractEvent({
                ...parameters,
                pollingInterval: 20,
              });
              attempt.onTeardown(unwatch);
              return unwatch;
            },
          } as PublicClient;
          return { ...created, client };
        },
      };
    },
  );
  vi.doMock("@chicmoz-pkg/message-bus", () => ({
    publishMessage: (topic: string, payload: unknown) => {
      attempt.published.push({ topic, payload: structuredClone(payload) });
      return Promise.resolve();
    },
    generateSvc: () => ({}),
    startSubscribe: () => Promise.resolve(),
  }));
  // No stored rows: every stream starts from scratch.
  vi.doMock("@chicmoz-pkg/postgres-helper", async () => {
    const { getTableName } = await import("drizzle-orm");
    type Table = Parameters<typeof getTableName>[0];
    return {
      generateSvc: () => ({}),
      getDb: () => ({
        select: () => ({
          from: (table: Table) => ({
            where: () => ({
              limit: () => {
                if (getTableName(table) === "heights") {
                  attempt.heightReads++;
                  return Promise.resolve([]);
                }
                return Promise.resolve([{ addresses: attempt.contracts }]);
              },
            }),
          }),
        }),
        insert: (table: Table) => ({
          values: () => ({
            onConflictDoUpdate: () => {
              if (getTableName(table) === "heights") {
                attempt.heightWrites++;
              }
              return Promise.resolve();
            },
          }),
        }),
      }),
    };
  });
  vi.doMock("../src/logger.js", () => ({
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message: string) => {
        attempt.errors.push(message);
      },
    },
  }));
};

let current: Attempt;
beforeEach(() => {
  current = newAttempt();
  loadService(current);
});
afterEach(() => current.teardown());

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
      name: z.string(),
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

const position = (log: RawLog) => [
  BigInt(log.blockNumber),
  BigInt(log.logIndex),
];
const byPosition = (a: RawLog, b: RawLog) => {
  const [[blockA, indexA], [blockB, indexB]] = [position(a), position(b)];
  return blockA === blockB ? Number(indexA - indexB) : Number(blockA - blockB);
};
const latest = (values: bigint[]) => values.reduce((a, b) => (a > b ? a : b));
const blocks = corpus.logs.map(({ log }) => BigInt(log.blockNumber));
const FIRST_BLOCK = blocks.reduce((a, b) => (a < b ? a : b));
const LAST_BLOCK = latest(blocks);
// Block times ahead of the clock are refused, so the clock stands a minute after the newest.
const CLOCK_MS = Number(
  (latest(
    [
      ...corpus.logs.map(({ log }) => log.blockTimestamp),
      ...Object.values(corpus.blockTimestamps),
    ]
      .filter((seconds) => seconds !== undefined)
      .map(BigInt),
  ) +
    60n) *
    1_000n,
);

// Constructed: what the registry, the governance contract and a proposal's
// payload answer to the reads the handlers make.
const { registryAddress, governanceAddress } = corpus.contracts;
const governance = getAddress(governanceAddress);
const governanceProposer = getAddress(
  corpus.contracts.governanceProposerAddress,
);
// Proposal 8's payload and creation time, as recorded.
const proposalPayload = getAddress(
  "0x5e9d4e98a9258951fcbbe644d6cbf122845f93be",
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
const blockOf = (name: string) => {
  const entry = corpus.logs.find((logged) => logged.name === name);
  if (entry === undefined) {
    throw new Error(`no corpus log ${name}`);
  }
  return BigInt(entry.log.blockNumber);
};
const callKey = (address: string, data: string, block: unknown) =>
  `${address.toLowerCase()} ${data} ${String(block)}`;
const read = (
  address: string,
  block: bigint | "latest",
  signature: string,
  args: bigint[],
  result: Hex,
): [string, Hex] => [
  callKey(
    address,
    concat([
      toFunctionSelector(signature),
      ...args.map((arg) => pad(toHex(arg))),
    ]),
    typeof block === "bigint" ? toHex(block) : block,
  ),
  result,
];
// Proposal 8 is the recorded logs'; 9, the constructed ProposalDropped's, differs
// in everything a frame carries, so reading one for the other shows.
const proposals = [
  {
    id: 8n,
    config: timing,
    cachedState: 0, // Pending
    state: 1, // Active
    proposer: governanceProposer,
    creation: 1_792_668_936n,
    summedBallot: { yea: 2n * 10n ** 24n, nay: 10n ** 23n },
    totalPower: 10n ** 27n,
  },
  {
    id: 9n,
    config: { ...timing, votingDuration: 7_200n, quorum: 2n * 10n ** 17n },
    cachedState: 6, // Droppable
    state: 7, // Dropped
    proposer: getAddress(`0x${"99".repeat(20)}`),
    creation: 1_792_700_000n,
    summedBallot: { yea: 5n * 10n ** 23n, nay: 3n * 10n ** 24n },
    totalPower: 3n * 10n ** 26n,
  },
];
// By address, calldata and block tag: a read with other arguments or at
// another block is unexpected.
const CALLS = new Map<string, Hex>([
  read(
    registryAddress,
    "latest",
    "getGovernance()",
    [],
    encodeFunctionResult({
      abi: RegistryAbi,
      functionName: "getGovernance",
      result: governance,
    }),
  ),
  read(
    governance,
    "latest",
    "governanceProposer()",
    [],
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "governanceProposer",
      result: governanceProposer,
    }),
  ),
  ...proposals.flatMap(({ id, state, totalPower, ...proposal }) => [
    read(
      governance,
      "latest",
      "getProposal(uint256)",
      [id],
      encodeFunctionResult({
        abi: GovernanceAbi,
        functionName: "getProposal",
        result: { ...proposal, payload: proposalPayload },
      }),
    ),
    read(
      governance,
      "latest",
      "getProposalState(uint256)",
      [id],
      encodeFunctionResult({
        abi: GovernanceAbi,
        functionName: "getProposalState",
        result: state,
      }),
    ),
    read(
      governance,
      "latest",
      "totalPowerAt(uint256)",
      [proposal.creation + proposal.config.votingDelay],
      encodeFunctionResult({
        abi: GovernanceAbi,
        functionName: "totalPowerAt",
        result: totalPower,
      }),
    ),
  ]),
  read(
    governance,
    blockOf("governance.ConfigurationUpdated"),
    "getConfiguration()",
    [],
    encodeFunctionResult({
      abi: GovernanceAbi,
      functionName: "getConfiguration",
      result: {
        proposeConfig: { lockDelay: 86_400n, lockAmount: 10n ** 25n },
        ...timing,
      },
    }),
  ),
  read(
    proposalPayload,
    blockOf("governance.Proposed"),
    "getURI()",
    [],
    encodeFunctionResult({
      abi: payloadAbi,
      functionName: "getURI",
      result: "https://example.com/payload.md",
    }),
  ),
  read(
    proposalPayload,
    "latest",
    "getOriginalPayload()",
    [],
    encodeFunctionResult({
      abi: payloadAbi,
      functionName: "getOriginalPayload",
      result: getAddress(`0x${"11".repeat(20)}`),
    }),
  ),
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
 * filter, timestamps and senders by hash, contract reads from CALLS. It keeps
 * no filters, as many public endpoints do. Anything else asked of it is
 * recorded in `unexpected`.
 */
const startNode = async (
  attempt: Attempt,
  { finalized, head }: { finalized: bigint; head: bigint },
) => {
  const unexpected: string[] = [];
  const filtersRefused: Filter[] = [];
  const logReads: { filter: Filter; logs: number }[] = [];
  const refuse = (what: string): Reply => {
    unexpected.push(what);
    return { error: { code: -32601, message: `unexpected ${what}` } };
  };
  const answer = (method: string, params: unknown[] = []): Reply => {
    const [first] = params;
    switch (method) {
      case "eth_chainId":
        return { result: toHex(corpus.chainId) };
      // viem's WebSocket keepalive.
      case "net_version":
        return { result: String(corpus.chainId) };
      case "eth_blockNumber":
        return { result: toHex(head) };
      case "eth_getBlockByNumber":
        return first === "finalized"
          ? {
              result: { number: toHex(finalized), hash: pad(toHex(finalized)) },
            }
          : refuse(`${method} ${String(first)}`);
      case "eth_getBlockByHash": {
        const timestamp = corpus.blockTimestamps[first as Hex];
        return timestamp === undefined
          ? refuse(`${method} ${String(first)}`)
          : { result: { hash: first, timestamp } };
      }
      case "eth_getTransactionByHash": {
        const from = corpus.transactionSenders[first as Hex];
        return from === undefined
          ? refuse(`${method} ${String(first)}`)
          : { result: { hash: first, from } };
      }
      case "eth_call": {
        const { to, data } = first as { to: Hex; data: Hex };
        const key = callKey(to, data, params[1]);
        const result = CALLS.get(key);
        return result === undefined ? refuse(`${method} ${key}`) : { result };
      }
      case "eth_newFilter":
        filtersRefused.push(first as Filter);
        return { error: { code: -32601, message: "method not supported" } };
      case "eth_getLogs": {
        const filter = first as Filter;
        const logs = corpus.logs
          .map(({ log }) => log)
          .filter((log) => inFilter(log, filter))
          .sort(byPosition);
        logReads.push({ filter, logs: logs.length });
        return { result: logs };
      }
      default:
        return refuse(method);
    }
  };
  const reply = (raw: string) => {
    const { id, method, params } = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    return JSON.stringify({ jsonrpc: "2.0", id, ...answer(method, params) });
  };
  const readBody = async (req: AsyncIterable<unknown>) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString();
  };
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      res.setHeader("content-type", "application/json");
      res.end(reply(raw));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (data) => socket.send(reply(String(data))));
  });
  server.listen(0, "127.0.0.1");
  attempt.onTeardown(async () => {
    wss.clients.forEach((client) => client.terminate());
    wss.close();
    server.closeAllConnections();
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  });
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    head,
    unexpected,
    filtersRefused,
    logReads,
  };
};
type Node = Awaited<ReturnType<typeof startNode>>;

const BOUND_MS = 30_000;
/** Resolves once `done` holds; rejects after BOUND_MS with `progress`. */
const until = async (done: () => boolean, progress: () => string) => {
  const start = performance.now();
  while (!done()) {
    if (performance.now() - start > BOUND_MS) {
      throw new Error(`not done after ${BOUND_MS} ms: ${progress()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** Runs the live path against `node` until every stream has handled what it read. */
const runLivePath = async (attempt: Attempt, node: Node) => {
  const webSocketUrl = `ws://127.0.0.1:${node.port}`;
  vi.stubEnv("ETHEREUM_WS_RPC_URL", webSocketUrl);
  const { initClient } = await import("../src/network-client/client/index.js");
  const { startContractWatchers } = await import(
    "../src/network-client/contracts/index.js"
  );
  initClient();
  await startContractWatchers();
  // A watcher reads its height row at start, asks for a filter on its first
  // poll and reads logs on its second; a handler ends a batch with a height write.
  const key = ({ address, topics }: Filter) =>
    JSON.stringify([address, topics]);
  const batches = () => node.logReads.filter(({ logs }) => logs > 0).length;
  await until(
    () => {
      const readToHead = new Set(
        node.logReads
          .filter(({ filter }) => BigInt(filter.toBlock) >= node.head)
          .map(({ filter }) => key(filter)),
      );
      return (
        attempt.heightReads > 0 &&
        node.filtersRefused.length === attempt.heightReads &&
        node.filtersRefused.every((filter) => readToHead.has(key(filter))) &&
        attempt.heightWrites === batches()
      );
    },
    () =>
      `${attempt.heightReads} streams, ${node.filtersRefused.length} first polls, ${attempt.heightWrites} of ${batches()} batches handled`,
  );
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

const framesByLog = (attempt: Attempt) => {
  const frames = new Map<RawLog, { topic: string; payload: unknown }[]>();
  for (const { topic, payload } of attempt.published) {
    const log = sourceOf(payload as Record<string, unknown>);
    frames.set(log, [...(frames.get(log) ?? []), { topic, payload }]);
  }
  return corpus.logs
    .map(({ name, log }) => ({ name, log }))
    .sort((a, b) => byPosition(a.log, b.log))
    .map(({ name, log }) => ({
      at: `${position(log).join(":")} ${name}`,
      frames: frames.get(log) ?? [],
    }));
};

it("the live path publishes the committed frames for the corpus logs", async () => {
  const attempt = current;
  // From the block after the finalized one to the block after the last log.
  const node = await startNode(attempt, {
    finalized: FIRST_BLOCK - 1n,
    head: LAST_BLOCK + 1n,
  });
  attempt.contracts = corpus.contracts;
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", `http://127.0.0.1:${node.port}`);
  vi.useFakeTimers({ now: CLOCK_MS, toFake: ["Date"] });
  attempt.onTeardown(() => vi.useRealTimers());

  await runLivePath(attempt, node);

  expect({ unexpected: node.unexpected, errors: attempt.errors }).toEqual({
    unexpected: [],
    errors: [],
  });
  await expect(canonicalJson(framesByLog(attempt))).toMatchFileSnapshot(
    "__snapshots__/l1-live-frames.json.snap",
  );
}, 60_000);
