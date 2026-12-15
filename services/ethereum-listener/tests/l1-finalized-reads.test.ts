import {
  FeeJuicePortalAbi,
  GovernanceAbi,
  GovernanceProposerAbi,
  InboxAbi,
  OutboxAbi,
  RegistryAbi,
  RollupAbi,
} from "@aztec-foundation/l1-artifacts";
import { listFixtures, loadFixture } from "@chicmoz/test-harness";
import { type Abi, type AbiEvent, getAddress } from "viem";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type RawLog,
  type Reply,
  createFakeL1Node,
  encodedLog,
  rawRecordedLog,
} from "./fake-l1-node.js";

const seam = vi.hoisted(() => {
  const nodeUrl = "http://l1-node.test/";
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", nodeUrl);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  return { nodeUrl };
});

vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: () => Promise.resolve(),
  publishKeyedMessage: () => Promise.resolve(),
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
    warn: () => undefined,
    error: () => undefined,
  },
}));

const node = createFakeL1Node({ url: seam.nodeUrl });

const ADDRESSES = loadFixture("testnet", "node-info", "node-info").data.result
  .l1ContractAddresses;
const address = (name: keyof typeof ADDRESSES) => {
  const value = ADDRESSES[name];
  if (typeof value !== "string") {
    throw new Error(`node-info has no ${name}`);
  }
  return getAddress(value);
};

let client: typeof import("../src/network-client/client/index.js");
let reads: typeof import("../src/svcs/poller-finalized-events/read-logs.js");
let routes: import("../src/network-client/contracts/event-routes.js").EventRoute[];
let contracts: import("../src/network-client/contracts/utils.js").AztecContracts;

beforeAll(async () => {
  vi.stubGlobal("fetch", node.fetch);
  client = await import("../src/network-client/client/index.js");
  reads = await import("../src/svcs/poller-finalized-events/read-logs.js");
  const { getTypedContract } = await import(
    "../src/network-client/contracts/utils.js"
  );
  const { buildEventRoutes } = await import(
    "../src/network-client/contracts/event-routes.js"
  );
  client.initClient();
  const publicClient = client.getPublicHttpClient();
  // Governance addresses as the listener reads them: checksummed.
  contracts = {
    rollup: getTypedContract(RollupAbi, address("rollupAddress"), publicClient),
    registry: getTypedContract(
      RegistryAbi,
      address("registryAddress"),
      publicClient,
    ),
    inbox: getTypedContract(InboxAbi, address("inboxAddress"), publicClient),
    outbox: getTypedContract(OutboxAbi, address("outboxAddress"), publicClient),
    feeJuicePortal: getTypedContract(
      FeeJuicePortalAbi,
      address("feeJuicePortalAddress"),
      publicClient,
    ),
    governance: getTypedContract(
      GovernanceAbi,
      address("governanceAddress"),
      publicClient,
    ),
    governanceProposer: getTypedContract(
      GovernanceProposerAbi,
      address("governanceProposerAddress"),
      publicClient,
    ),
  };
  routes = buildEventRoutes(contracts);
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  node.logs.splice(0);
  node.calls.splice(0);
  node.setScript(() => undefined);
});

const FROM = 12_000_000n;
const TO = FROM + 500n;
const MIDDLE = FROM + 250n;

const allRoutes = () => ({
  addresses: [...new Set(routes.map((route) => route.address))],
  topics: [...new Set(routes.map((route) => route.topic0))],
});

describe("one log query for every finalized stream", () => {
  // The finalized poller read each stream before as below: its structured
  // rollup and fee juice portal events through the client, the others through
  // the contract, with empty arguments.
  const CLIENT_READS = new Set([
    "rollup CheckpointProposed",
    "rollup L2ProofVerified",
    "feeJuicePortal DepositToAztecPublic",
  ]);
  type ReadEvents = (
    args: Record<string, unknown>,
    options: { fromBlock: bigint; toBlock: bigint },
  ) => Promise<unknown>;
  const readOnItsOwn = (
    route: (typeof routes)[number],
    fromBlock: bigint,
    toBlock: bigint,
  ) =>
    CLIENT_READS.has(`${route.contractName} ${route.eventName}`)
      ? client.getPublicHttpClient().getContractEvents({
          fromBlock,
          toBlock,
          eventName: route.eventName,
          address: route.address,
          abi: contracts[route.contractName].abi as Abi,
        })
      : (
          contracts[route.contractName].getEvents as unknown as Record<
            string,
            ReadEvents
          >
        )[route.eventName]({}, { fromBlock, toBlock });

  const corpus = (): RawLog[] => {
    let logIndex = 0;
    const logs: RawLog[] = [];
    // Two logs of every routed event, either side of MIDDLE.
    for (const route of routes) {
      for (const block of [FROM + 10n, MIDDLE + 10n]) {
        logs.push(
          encodedLog({
            event: route.abiEvent,
            address: route.address,
            blockNumber: block,
            logIndex: logIndex++,
          }),
        );
      }
    }
    // The recorded testnet logs, at their own addresses.
    for (const name of listFixtures("testnet", "l1-log")) {
      const { log } = loadFixture("testnet", "l1-log", name).data;
      logs.push(rawRecordedLog(log, FROM + 20n, logIndex++));
    }
    const event = (abi: Abi, name: string) =>
      abi.find(
        (item) => item.type === "event" && item.name === name,
      ) as AbiEvent;
    const voteCast = event(GovernanceAbi, "VoteCast");
    const proofVerified = encodedLog({
      event: event(RollupAbi, "L2ProofVerified"),
      address: contracts.rollup.address,
      blockNumber: FROM + 30n,
      logIndex: logIndex++,
    });
    logs.push(
      // Lower-case address, as some nodes answer.
      {
        ...encodedLog({
          event: voteCast,
          address: contracts.governance.address,
          blockNumber: FROM + 40n,
          logIndex: logIndex++,
        }),
        address:
          contracts.governance.address.toLowerCase() as RawLog["address"],
      },
      // A routed address with another contract's routed event: the combined
      // query matches it, no per-stream query did.
      encodedLog({
        event: voteCast,
        address: contracts.rollup.address,
        blockNumber: FROM + 50n,
        logIndex: logIndex++,
      }),
      // Data that does not fit its event.
      { ...proofVerified, topics: proofVerified.topics.slice(0, 1) },
    );
    return logs;
  };

  // Catches a stream handed other logs than it was before, in content, order
  // or decoding, which would change what it publishes and stores.
  it("hands each stream the logs viem's per-stream read gave it", async () => {
    node.logs.push(...corpus());
    const logs = await reads.readLogs(allRoutes(), FROM, TO);
    expect(node.callsOf("eth_getLogs")).toHaveLength(1);
    let handed = 0;
    for (const route of routes) {
      const own = reads.logsOfRoute(route, logs);
      expect(own).toStrictEqual(await readOnItsOwn(route, FROM, TO));
      handed += own.length;
    }
    // Every log but the one under another contract's event is handed once.
    expect(handed).toBe(logs.length - 1);
  });
});

describe("a log as the node answers it", () => {
  const voteCast = () => {
    const route = routes.find(
      ({ contractName, eventName }) =>
        contractName === "governance" && eventName === "VoteCast",
    );
    if (route === undefined) {
      throw new Error("no governance VoteCast route");
    }
    return route;
  };
  const handed = async (log: RawLog) => {
    node.logs.splice(0, node.logs.length, log);
    const logs = await reads.readLogs(allRoutes(), FROM, TO);
    return reads.logsOfRoute(voteCast(), logs);
  };

  // Catches a log decoded from what the node adds to it, or dropped for the
  // case of its selector: either publishes other than what the chain logged.
  it.each<[string, (log: RawLog) => RawLog]>([
    [
      "fields of its own",
      (log) =>
        ({ ...log, args: { voter: "0xdead" }, eventName: "Forged" }) as RawLog,
    ],
    [
      "an uppercase selector",
      (log) => ({
        ...log,
        topics: log.topics.map((topic, i) =>
          i === 0 ? (`0x${topic.slice(2).toUpperCase()}` as const) : topic,
        ),
      }),
    ],
  ])(
    "is decoded from its own topics and data when it comes with %s",
    async (_case, alter) => {
      const log = encodedLog({
        event: voteCast().abiEvent,
        address: voteCast().address,
        blockNumber: FROM + 10n,
        logIndex: 0,
      });
      const honest = await handed(log);
      expect(honest).toHaveLength(1);
      expect(await handed(alter(log))).toStrictEqual(honest);
    },
  );
});

describe("node limits on a log query", () => {
  const twoLogs = () => {
    const [route] = routes;
    return [FROM + 1n, TO - 1n].map((block, i) =>
      encodedLog({
        event: route.abiEvent,
        address: route.address,
        blockNumber: block,
        logIndex: i,
      }),
    );
  };
  const queriedRanges = () =>
    node.callsOf("eth_getLogs").map(({ params }) => {
      const [{ fromBlock, toBlock }] = params as [
        { fromBlock: string; toBlock: string },
      ];
      return [BigInt(fromBlock), BigInt(toBlock)];
    });

  // Catches a range a node refuses for its size failing the pass on every
  // try, which would hold every stream in it back for good.
  it.each([
    "Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range",
    "query returned more than 10000 results",
    "Requested range exceeds maximum RPC range limit",
    "block range is too wide",
    "eth_getLogs is limited to a 10,000 blocks range",
    "You can make eth_getLogs requests with up to a 10 block range.",
  ])(
    "a query refused for its size (%s) is read again as halves, in order",
    async (message) => {
      node.logs.push(...twoLogs());
      // Refuses any query over 300 blocks, as a node with a range cap does.
      node.setScript(({ method, params }) => {
        const [{ fromBlock, toBlock }] = params as [
          { fromBlock: string; toBlock: string },
        ];
        return method === "eth_getLogs" &&
          BigInt(toBlock) - BigInt(fromBlock) > 300n
          ? { error: { code: -32602, message } }
          : undefined;
      });
      const logs = await reads.readLogs(allRoutes(), FROM, TO);
      expect(logs.map((log) => log.blockNumber)).toEqual([FROM + 1n, TO - 1n]);
      expect(queriedRanges()).toEqual([
        [FROM, TO],
        [FROM, MIDDLE],
        [MIDDLE + 1n, TO],
      ]);
    },
  );

  // Catches a refusal that no narrower query cures read as a size refusal,
  // which would multiply the queries against an endpoint refusing them.
  it.each<[string, Reply, number]>([
    ["an HTTP 429", { status: 429 }, 4],
    [
      "an HTTP 429 whose text reads as a size refusal",
      {
        status: 429,
        body: { error: { code: 429, message: "block range limit exceeded" } },
      },
      4,
    ],
    [
      "a JSON-RPC rate limit",
      {
        error: {
          code: -32005,
          message: "daily request count exceeded, request rate limited",
        },
      },
      4,
    ],
    [
      "a JSON-RPC 429 whose text reads as a size refusal",
      { error: { code: 429, message: "block range limit exceeded" } },
      1,
    ],
    [
      "a limit that names a maximum, but no size",
      {
        error: {
          code: -32005,
          message: "Exceeded the maximum number of concurrent requests",
        },
      },
      4,
    ],
    [
      "an exhausted quota that also names a block range",
      {
        error: {
          code: -32000,
          message:
            "Daily quota exceeded. Free tier supports up to a 10 block range.",
        },
      },
      1,
    ],
    [
      "a range past the node's head",
      {
        error: {
          code: -32000,
          message: "block range extends beyond current head block",
        },
      },
      1,
    ],
    [
      "a range that exceeds the node's head",
      {
        error: { code: -32000, message: "block range exceeds current head" },
      },
      1,
    ],
  ])(
    "%s is retried by the client as before, never split",
    async (_case, refusal, attempts) => {
      node.setScript(({ method }) =>
        method === "eth_getLogs" ? refusal : undefined,
      );
      await expect(reads.readLogs(allRoutes(), FROM, TO)).rejects.toThrow();
      // The request and the transport's retries, all over the whole range.
      expect(queriedRanges()).toEqual(Array(attempts).fill([FROM, TO]));
    },
  );

  // Catches the client's retry dropped from the log read.
  it("a query answered after two 429s resolves with the node's logs", async () => {
    node.logs.push(...twoLogs());
    let refusals = 2;
    node.setScript(({ method }) =>
      method === "eth_getLogs" && refusals-- > 0 ? { status: 429 } : undefined,
    );
    const logs = await reads.readLogs(allRoutes(), FROM, TO);
    expect(logs).toHaveLength(2);
    expect(queriedRanges()).toHaveLength(3);
  });
});
