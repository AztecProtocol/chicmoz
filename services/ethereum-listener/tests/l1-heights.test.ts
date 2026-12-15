import { GovernanceAbi, RegistryAbi } from "@aztec-foundation/l1-artifacts";
import { loadFixture } from "@chicmoz/test-harness";
import {
  type AbiEvent,
  type Hex,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  hexToBigInt,
  toEventSelector,
  toHex,
} from "viem";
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
  type FakeL1Node,
  type RawLog,
  createFakeL1Node,
  encodedLog,
  rawRecordedLog,
} from "./fake-l1-node.js";

type Row = { latestPendingHeight: bigint; latestFinalizedHeight: bigint };

const seam = vi.hoisted(() => {
  const nodeUrl = "http://l1-node.test/";
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", nodeUrl);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  return {
    nodeUrl,
    /** L1 block number of every event the bus accepted. */
    published: [] as bigint[],
    /** Event type of every message the bus accepted. */
    publishedTypes: [] as string[],
    /** Key of every stored row read, in order. */
    rowReads: [] as string[],
    /** Keys of the rows whose read rejects. */
    failRowReads: new Set<string>(),
    failPublish: new Set<bigint>(),
    rows: new Map<string, unknown>(),
  };
});

vi.mock("@chicmoz-pkg/message-bus", async (importOriginal) => ({
  MessageSerializationError: (
    await importOriginal<typeof import("@chicmoz-pkg/message-bus")>()
  ).MessageSerializationError,
  publishMessage: (topic: string, payload: { l1BlockNumber: unknown }) => {
    const height = BigInt(String(payload.l1BlockNumber));
    if (seam.failPublish.has(height)) {
      return Promise.reject(new Error("publish rejected"));
    }
    seam.published.push(height);
    seam.publishedTypes.push(topic.split("__")[1]);
    return Promise.resolve();
  },
  publishKeyedMessage: () => Promise.resolve(),
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
// Rows keyed by the WHERE parameters; writes apply setHeight's greatest() upsert.
vi.mock("@chicmoz-pkg/postgres-helper", async () => {
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  type Table = Parameters<typeof getTableName>[0];
  const key = (table: Table, values: unknown[]) =>
    [getTableName(table), ...values].join("|");
  const max = (stored: bigint, next: bigint | undefined) =>
    next !== undefined && next > stored ? next : stored;
  return {
    generateSvc: () => ({}),
    getDb: () => ({
      select: () => ({
        from: (table: Table) => ({
          // Awaited without a WHERE: the highest stored finalized height.
          then: (resolve: (rows: { height: bigint | null }[]) => unknown) =>
            resolve([
              {
                height: [...seam.rows]
                  .filter(([rowKey]) => rowKey.startsWith("heights|"))
                  .map(([, row]) => (row as Row).latestFinalizedHeight)
                  .reduce<bigint | null>(
                    (highest, height) =>
                      highest === null || height > highest ? height : highest,
                    null,
                  ),
              },
            ]),
          where: (where: Parameters<typeof dialect.sqlToQuery>[0]) => ({
            limit: () => {
              const rowKey = key(table, dialect.sqlToQuery(where).params);
              seam.rowReads.push(rowKey);
              if (seam.failRowReads.has(rowKey)) {
                return Promise.reject(new Error("row read failed"));
              }
              const row = seam.rows.get(rowKey);
              return Promise.resolve(row ? [row] : []);
            },
          }),
        }),
      }),
      insert: (table: Table) => ({
        values: (values: {
          contractName: string;
          contractAddress: string;
          eventName: string;
          latestPendingHeight?: bigint;
          latestFinalizedHeight?: bigint;
        }) => ({
          onConflictDoUpdate: () => {
            const rowKey = key(table, [
              values.contractName,
              values.contractAddress,
              values.eventName,
            ]);
            const row = (seam.rows.get(rowKey) as Row | undefined) ?? {
              latestPendingHeight: 0n,
              latestFinalizedHeight: 0n,
            };
            seam.rows.set(rowKey, {
              latestPendingHeight: max(
                row.latestPendingHeight,
                values.latestPendingHeight,
              ),
              latestFinalizedHeight: max(
                row.latestFinalizedHeight,
                values.latestFinalizedHeight,
              ),
            });
            return Promise.resolve();
          },
        }),
      }),
    }),
  };
});
vi.mock("../src/logger.js", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
}));

const ADDRESSES = loadFixture("testnet", "node-info", "node-info").data.result
  .l1ContractAddresses;
const address = (name: keyof typeof ADDRESSES) => {
  const value = ADDRESSES[name];
  if (typeof value !== "string") {
    throw new Error(`node-info has no ${name}`);
  }
  return getAddress(value);
};
const GOVERNANCE = address("governanceAddress");
const GOVERNANCE_PROPOSER = address("governanceProposerAddress");

/** Whether `data` calls `functionName` of `abi`. */
const calls = (
  abi: typeof RegistryAbi | typeof GovernanceAbi,
  functionName: string,
  data: Hex,
) => {
  try {
    return decodeFunctionData({ abi, data }).functionName === functionName;
  } catch {
    return false;
  }
};

const node: FakeL1Node = createFakeL1Node({
  url: seam.nodeUrl,
  call: (to, data) => {
    if (calls(RegistryAbi, "getGovernance", data)) {
      return encodeFunctionResult({
        abi: RegistryAbi,
        functionName: "getGovernance",
        result: GOVERNANCE,
      });
    }
    if (calls(GovernanceAbi, "governanceProposer", data)) {
      return encodeFunctionResult({
        abi: GovernanceAbi,
        functionName: "governanceProposer",
        result: GOVERNANCE_PROPOSER,
      });
    }
    return undefined;
  },
});

let contractsModule: typeof import("../src/network-client/contracts/index.js");
let pass: typeof import("../src/svcs/poller-finalized-events/finalized-pass.js");
let routesModule: typeof import("../src/svcs/events-watcher/routes.js");
let contracts: Awaited<ReturnType<typeof contractsModule.getL1Contracts>>;

beforeAll(async () => {
  vi.stubGlobal("fetch", node.fetch);
  const { initClient } = await import("../src/network-client/client/index.js");
  contractsModule = await import("../src/network-client/contracts/index.js");
  pass = await import("../src/svcs/poller-finalized-events/finalized-pass.js");
  routesModule = await import("../src/svcs/events-watcher/routes.js");
  initClient();
  node.setFinalized(TIP);
  seam.rows.set("l1ContractAddresses|TESTNET", { addresses: ADDRESSES });
  contracts = await contractsModule.getL1Contracts();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// The testnet rollup's genesis, which the listener knows by its address.
const GENESIS = 11_969_225n;
// Stored before each test, above the rollup's genesis.
const H0 = 12_200_000n;
const TIP = H0 + 800n; // finalized: the first pass reads one 501-block range
const CHUNK_END = H0 + 501n;
const [B1, B2, B3] = [H0 + 100n, H0 + 200n, H0 + 300n];

const eventOf = (
  contract: keyof typeof contracts,
  eventName: string,
): AbiEvent => {
  const event = (
    contracts[contract].abi as readonly { type: string; name?: string }[]
  ).find((item) => item.type === "event" && item.name === eventName);
  if (event === undefined) {
    throw new Error(`no ${eventName} in the ${contract} ABI`);
  }
  return event as AbiEvent;
};

// The generic dedupe and the block time cache are module-level, so every log
// gets a fresh index and a test's failing block is read by no other test.
let nextLogIndex = 0;

type Family = {
  family: string;
  contract: keyof typeof contracts;
  eventName: string;
  /** Its row in `heights`. */
  heightEvent: string;
  logAt: (blockNumber: bigint) => RawLog;
};

const recordedFamily = (
  family: string,
  name: string,
  heightEvent?: string,
): Family => {
  const { contract, eventName, log } = loadFixture(
    "testnet",
    "l1-log",
    name,
  ).data;
  return {
    family,
    contract: contract as keyof typeof contracts,
    eventName,
    heightEvent: heightEvent ?? eventName,
    logAt: (blockNumber) => rawRecordedLog(log, blockNumber, nextLogIndex++),
  };
};

// One representative per way a callback handles a failing log; the other
// event types of a family share its callback shape.
const ROLLUP = recordedFamily(
  "rollup L2ProofVerified (skips an invalid log)",
  "proof-verified-33608",
);
const GOVERNANCE_FAMILY: Family = {
  family: "governance GovernanceProposerUpdated (batch throws)",
  contract: "governance",
  eventName: "GovernanceProposerUpdated",
  heightEvent: "GovernanceProposerUpdated",
  logAt: (blockNumber) =>
    encodedLog({
      event: eventOf("governance", "GovernanceProposerUpdated"),
      address: GOVERNANCE,
      blockNumber,
      logIndex: nextLogIndex++,
    }),
};
const GENERIC = recordedFamily(
  "generic rollup ValidatorQueued (batch throws, dedupes)",
  "rollup-validator-queued",
  "ValidatorQueued(generic)",
);
const DEPOSIT = recordedFamily("deposit", "deposit-to-aztec-public");

const heightKey = (f: Family) =>
  ["heights", f.contract, contracts[f.contract].address, f.heightEvent].join(
    "|",
  );
const stored = (f: Family) => {
  const row = seam.rows.get(heightKey(f)) as Row | undefined;
  if (!row) {
    throw new Error(`no stored height for ${f.family}`);
  }
  return row.latestFinalizedHeight;
};
const storeHeight = (f: Family, height: bigint) =>
  seam.rows.set(heightKey(f), {
    latestPendingHeight: height,
    latestFinalizedHeight: height,
  });

/** Every height row of the routed streams, set to `height`. */
const storeAll = (height: bigint) => {
  for (const route of routesModule.buildLiveRoutes(contracts).byKey.values()) {
    seam.rows.set(
      [
        "heights",
        route.contractName,
        contracts[route.contractName].address,
        route.generic ? `${route.eventName}(generic)` : route.eventName,
      ].join("|"),
      { latestPendingHeight: height, latestFinalizedHeight: height },
    );
  }
};

type LogQuery = {
  fromBlock: bigint;
  toBlock: bigint;
  addresses: string[];
  topics: string[];
};
const logQueries = (): LogQuery[] =>
  node.callsOf("eth_getLogs").map(({ params }) => {
    const [filter] = params as [
      { address: Hex[]; topics: [Hex[]]; fromBlock: Hex; toBlock: Hex },
    ];
    return {
      fromBlock: hexToBigInt(filter.fromBlock),
      toBlock: hexToBigInt(filter.toBlock),
      addresses: filter.address.map((a) => a.toLowerCase()).sort(),
      topics: filter.topics[0].map((t) => t.toLowerCase()).sort(),
    };
  });
const ranges = () =>
  logQueries().map(({ fromBlock, toBlock }) => ({ fromBlock, toBlock }));

const poll = () => pass.runFinalizedPass({ contracts, finalized: TIP });

beforeEach(() => {
  node.logs.splice(0);
  node.calls.splice(0);
  node.setScript(() => undefined);
  seam.published.splice(0);
  seam.publishedTypes.splice(0);
  seam.failPublish.clear();
  seam.failRowReads.clear();
  storeAll(H0);
});

// The stored height is the planner's range and the callback's store together;
// a callback with a stub tracker shows neither.
describe("finalized poller heights", () => {
  // Catches a batch that never stores its height, so the backfill never advances.
  it.each([ROLLUP, GOVERNANCE_FAMILY, GENERIC])(
    "$family: a delivered batch stores the end of the range it read, and the next pass starts after it",
    async (f) => {
      node.logs.push(...[B1, B2, B3].map(f.logAt));
      await poll();
      expect(seam.published).toEqual([B1, B2, B3]);
      expect(stored(f)).toBe(CHUNK_END);
      await poll();
      expect(stored(f)).toBe(TIP);
      // Block numbers, never the finalized tag: the node answering the log
      // read may resolve the tag below the block the pass stores.
      expect(ranges()).toEqual([
        { fromBlock: H0 + 1n, toBlock: CHUNK_END },
        { fromBlock: CHUNK_END + 1n, toBlock: TIP },
      ]);
    },
  );

  // Catches a failed publish or L1 read that leaves its log outside every later pass's range.
  it.each([
    { f: ROLLUP, kind: "publish", at: B2 },
    { f: ROLLUP, kind: "L1 read", at: B2 + 1n },
    { f: GOVERNANCE_FAMILY, kind: "publish", at: B2 },
    { f: GENERIC, kind: "publish", at: B2 },
  ])(
    "$f.family: the next pass re-reads and delivers a log whose $kind failed",
    async ({ f, kind, at }) => {
      node.logs.push(...[B1, at, B3].map(f.logAt));
      if (kind === "publish") {
        seam.failPublish.add(at);
      } else {
        // An error the block read does not retry.
        node.setScript(({ method, params }) =>
          method === "eth_getBlockByHash" &&
          hexToBigInt(params[0] as Hex) === at
            ? { error: { code: -32601, message: "L1 read failed" } }
            : undefined,
        );
      }
      await expect(poll()).rejects.toThrow("finalized event polls failed");
      expect(stored(f)).toBeLessThan(at);
      seam.failPublish.clear();
      node.setScript(() => undefined);
      await poll();
      expect([...new Set(seam.published)]).toEqual([B1, at, B3]);
      expect(stored(f)).toBe(CHUNK_END);
    },
  );

  // Catches a malformed log, which fails on every read, holding its stream back for good.
  it("rollup: a log whose data does not fit its event is skipped and the stored height still advances", async () => {
    const [first, malformed, last] = [B1, B2, B3].map(ROLLUP.logAt);
    // Topics short of the event's indexed arguments: viem hands the handler
    // the log without arguments, which fail the schema.
    node.logs.push(
      first,
      { ...malformed, topics: [malformed.topics[0]] },
      last,
    );
    await poll();
    expect(seam.published).toEqual([B1, B3]);
    expect(stored(ROLLUP)).toBe(CHUNK_END);
  });

  // Catches a failing stream that keeps the streams read with it from running.
  it("a stream whose delivery rejects does not hold back the others", async () => {
    node.logs.push(GOVERNANCE_FAMILY.logAt(B2), ...[B1, B3].map(GENERIC.logAt));
    seam.failPublish.add(B2);
    await expect(poll()).rejects.toThrow("publish rejected");
    expect(seam.published).toEqual([B1, B3]);
    expect(stored(GENERIC)).toBe(CHUNK_END);
    expect(stored(GOVERNANCE_FAMILY)).toBe(H0);
  });

  // Catches a stream whose stored height cannot be read keeping every other
  // stream from being read.
  it("a stream whose stored height cannot be read does not hold back the others", async () => {
    seam.failRowReads.add(heightKey(GOVERNANCE_FAMILY));
    node.logs.push(GOVERNANCE_FAMILY.logAt(B1), GENERIC.logAt(B2));
    await expect(poll()).rejects.toThrow("row read failed");
    expect(seam.published).toEqual([B2]);
    expect(stored(GENERIC)).toBe(CHUNK_END);
    expect(stored(GOVERNANCE_FAMILY)).toBe(H0);
  });

  // Catches a pass that queries the node when the finalized block has not
  // moved since the last one.
  it("with every stream at the finalized block, a pass queries no logs and reads no contract", async () => {
    await contractsModule.getL1Contracts();
    storeAll(TIP);
    node.calls.splice(0);
    await poll();
    expect(node.calls).toEqual([]);
  });

  // Catches a pass that reads each stream on its own again: one query per
  // stream is the cost this pass exists to cut.
  it("streams at one height share one log query per pass, and the warm address cache adds no read", async () => {
    await contractsModule.getL1Contracts();
    node.calls.splice(0);
    await poll();
    const { addresses, topics } = routesModule.buildLiveRoutes(contracts);
    expect(logQueries()).toEqual([
      {
        fromBlock: H0 + 1n,
        toBlock: CHUNK_END,
        addresses: [...addresses].sort(),
        topics: topics.map((t) => t.toLowerCase()).sort(),
      },
    ]);
    expect(node.callsOf("eth_call")).toHaveLength(0);
  });

  // Catches a stream reset to replay from genesis that either stalls the
  // others until it catches up or drags them back with it.
  it("a stream reset to 0 replays from genesis in a query of its own while the others keep reading at their height", async () => {
    storeHeight(ROLLUP, 0n);
    node.logs.push(
      ROLLUP.logAt(GENESIS + 10n),
      ROLLUP.logAt(B1),
      GENERIC.logAt(B2),
    );
    await poll();
    const proofVerified = toEventSelector(eventOf("rollup", "L2ProofVerified"));
    const [replay, others] = logQueries();
    expect(replay).toEqual({
      fromBlock: GENESIS,
      toBlock: GENESIS + 500n,
      addresses: [contracts.rollup.address.toLowerCase()],
      topics: [proofVerified],
    });
    // The others' query leaves the reset stream out, so its log at B1 waits.
    expect(others).toMatchObject({ fromBlock: H0 + 1n, toBlock: CHUNK_END });
    expect(others.topics).not.toContain(proofVerified);
    expect(seam.published.sort((a, b) => (a < b ? -1 : 1))).toEqual([
      GENESIS + 10n,
      B2,
    ]);
    expect(stored(ROLLUP)).toBe(GENESIS + 500n);
    expect(stored(GENERIC)).toBe(CHUNK_END);
  });

  // Catches a pass that takes the genesis of a rollup stored after its routes
  // were built, so a reset stream skips or re-reads blocks of its own rollup.
  it("a stream reset to 0 replays from the genesis of the rollup its pass reads, whatever is stored since", async () => {
    storeHeight(ROLLUP, 0n);
    const other = { ...ADDRESSES, rollupAddress: GOVERNANCE };
    seam.rows.set("l1ContractAddresses|TESTNET", { addresses: other });
    try {
      await poll();
    } finally {
      seam.rows.set("l1ContractAddresses|TESTNET", { addresses: ADDRESSES });
    }
    expect(ranges()).toContainEqual({
      fromBlock: GENESIS,
      toBlock: GENESIS + 500n,
    });
    expect(stored(ROLLUP)).toBe(GENESIS + 500n);
  });

  // Catches a stream ahead of the others that is handed logs it already
  // delivered, or that reads and stores another range than it would alone.
  it("a stream ahead of the others reads the range it would read alone, in a query of its own", async () => {
    storeHeight(GENERIC, B1);
    node.logs.push(GENERIC.logAt(B1 - 50n), GENERIC.logAt(B2));
    await poll();
    expect(
      ranges().sort((a, b) => (a.fromBlock < b.fromBlock ? -1 : 1)),
    ).toEqual([
      { fromBlock: H0 + 1n, toBlock: CHUNK_END },
      { fromBlock: B1 + 1n, toBlock: B1 + 501n },
    ]);
    expect(seam.published).toEqual([B2]);
    expect(stored(GENERIC)).toBe(B1 + 501n);
    expect(stored(ROLLUP)).toBe(CHUNK_END);
  });
});

describe("generic contract events", () => {
  // Catches an event published as generic only live, so its rows never become finalized.
  it("the live routes and the finalized poller cover the same generic events", async () => {
    seam.rowReads.splice(0);
    await poll();
    // A generic stream reads its own stored row, named `<event>(generic)`.
    const finalized = seam.rowReads
      .filter((rowKey) => rowKey.endsWith("(generic)"))
      .map((rowKey) => rowKey.split("|"))
      .map(([, name, , event]) => `${name} ${event.replace("(generic)", "")}`)
      .sort();
    const live = [...routesModule.buildLiveRoutes(contracts).byKey.values()]
      .filter(({ generic }) => generic)
      .map(({ contractName, eventName }) => `${contractName} ${eventName}`)
      .sort();
    expect(live.length).toBeGreaterThan(0);
    expect(finalized).toEqual(live);
  });

  // Catches a staking event left unrouted, or a name the pinned ABI does not
  // have, which getGenericEventNames drops without an error.
  it("routes every per-attester staking event of the rollup as a generic event", () => {
    const routed = [...routesModule.buildLiveRoutes(contracts).byKey.values()]
      .filter(({ contractName, generic }) => contractName === "rollup" && generic)
      .map(({ eventName }) => eventName);
    expect(routed).toEqual(
      expect.arrayContaining([
        "ValidatorQueued",
        "Deposit",
        "FailedDeposit",
        "WithdrawInitiated",
        "WithdrawInitiatedByAttester",
        "WithdrawFinalized",
        "Slashed",
      ]),
    );
  });

  // Catches a second, generic copy of a deposit, or a deposit losing its structured frame.
  it("DepositToAztecPublic has no generic copy: a finalized deposit is published once, as its structured event", async () => {
    node.logs.push(DEPOSIT.logAt(B1));
    await poll();
    expect(seam.published).toEqual([B1]);
    expect(seam.publishedTypes).toEqual(["L1_FEE_JUICE_PORTAL_DEPOSIT_EVENT"]);
  });
});

describe("governance addresses", () => {
  const governanceReads = () =>
    node
      .callsOf("eth_call")
      .filter(({ params }) =>
        calls(RegistryAbi, "getGovernance", (params[0] as { data: Hex }).data),
      ).length;

  beforeEach(() => {
    contractsModule.forgetGovernanceAddresses();
  });

  // Catches the two reads every caller of getL1Contracts made, on every pass
  // and for every stream.
  it("are read once and kept for an hour, callers meanwhile sharing the read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const [first, second] = await Promise.all([
        contractsModule.getL1Contracts(),
        contractsModule.getL1Contracts(),
      ]);
      await contractsModule.getL1Contracts();
      expect(governanceReads()).toBe(1);
      expect(first.governanceProposer.address).toBe(GOVERNANCE_PROPOSER);
      expect(second.governance.address).toBe(GOVERNANCE);
      vi.advanceTimersByTime(contractsModule.GOVERNANCE_ADDRESSES_TTL_MS);
      await contractsModule.getL1Contracts();
      expect(governanceReads()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Catches an address change that the finalized poller would follow only an
  // hour late, reading the old address meanwhile.
  it.each([
    ["governance GovernanceProposerUpdated", GOVERNANCE_FAMILY.logAt],
    [
      "registry CanonicalRollupUpdated",
      (blockNumber: bigint) =>
        encodedLog({
          event: eventOf("registry", "CanonicalRollupUpdated"),
          address: contracts.registry.address,
          blockNumber,
          logIndex: nextLogIndex++,
        }),
    ],
  ])("are read again after a pass delivers a %s", async (_event, logAt) => {
    await contractsModule.getL1Contracts();
    node.logs.push(logAt(B1));
    await poll();
    expect(seam.published).toEqual([B1]);
    await contractsModule.getL1Contracts();
    expect(governanceReads()).toBe(2);
  });

  const governanceReadBlocks = () =>
    node.callsOf("eth_call").map(({ params }) => params[1]);

  // Catches an address read at the head, which a reorg can take back while
  // the cache keeps it, or the two read at different blocks.
  it("are read at the finalized block", async () => {
    await contractsModule.getL1Contracts();
    expect(governanceReadBlocks()).toEqual([toHex(TIP), toHex(TIP)]);
  });

  // Catches a node whose finalized block lags, before or after a restart,
  // answering an address that a change the poller already stored replaced;
  // the cache would keep it, and no later pass would read that change again.
  it("are read no lower than the highest block the poller has stored", async () => {
    storeAll(CHUNK_END);
    node.setFinalized(H0);
    try {
      await contractsModule.getL1Contracts();
    } finally {
      node.setFinalized(TIP);
    }
    expect(governanceReadBlocks()).toEqual([
      toHex(CHUNK_END),
      toHex(CHUNK_END),
    ]);
  });

  // Catches the addresses of one registry served for another.
  it("are read again for another registry", async () => {
    await contractsModule.getL1Contracts();
    const other = { ...ADDRESSES, registryAddress: GOVERNANCE };
    seam.rows.set("l1ContractAddresses|TESTNET", { addresses: other });
    try {
      await contractsModule.getL1Contracts();
    } finally {
      seam.rows.set("l1ContractAddresses|TESTNET", { addresses: ADDRESSES });
    }
    expect(governanceReads()).toBe(2);
  });

  // Catches a failed read kept for an hour, which would stop every pass.
  it("are read again after a read that failed", async () => {
    // An error the client does not retry.
    node.setScript(({ method }) =>
      method === "eth_call"
        ? { error: { code: -32601, message: "L1 read failed" } }
        : undefined,
    );
    await expect(contractsModule.getL1Contracts()).rejects.toThrow();
    node.setScript(() => undefined);
    const { governance } = await contractsModule.getL1Contracts();
    expect(governance.address).toBe(GOVERNANCE);
  });
});
