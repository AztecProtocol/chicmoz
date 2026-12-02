import { loadFixture } from "@chicmoz/test-harness";
import { getAddress, pad, toHex } from "viem";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { initClient } from "../src/network-client/client/index.js";
import { governanceProposerUpdatedEventCallbacks } from "../src/network-client/contracts/callbacks/index.js";
import { getAllContractsEvents } from "../src/network-client/contracts/get-events.js";
import { getL1Contracts } from "../src/network-client/contracts/index.js";
import { type AztecContracts } from "../src/network-client/contracts/utils.js";
import {
  watchAllContractsEvents,
  watchContractEventsGeneric,
  watchGovernanceStructuredEvent,
  watchRollupL2ProofVerified,
} from "../src/network-client/contracts/watch-events.js";

type Range = { fromBlock: bigint; toBlock: bigint | "finalized" };
type Log = { blockNumber: bigint; logIndex: number };
type Row = { latestPendingHeight: bigint; latestFinalizedHeight: bigint };
type EventQuery = { address: string; eventName: string };
type Watch = { fromBlock: bigint; onLogs: (logs: Log[]) => void };

const seam = vi.hoisted(() => {
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  return {
    /** The block the node answering a log read resolves `finalized` to. */
    tip: 0n,
    /** Logs on L1, keyed `<contract address>.<event name>`. */
    chain: new Map<string, Log[]>(),
    reads: [] as ({ stream: string } & Range)[],
    /** Every watcher started on a stream, in order. */
    watches: new Map<string, Watch[]>(),
    contractReads: {} as Record<string, unknown>,
    /** L1 block number of every event the bus accepted. */
    published: [] as bigint[],
    /** Event type of every message the bus accepted. */
    publishedTypes: [] as string[],
    /** Key of every stored row read, in order. */
    rowReads: [] as string[],
    failPublish: new Set<bigint>(),
    /** Blocks whose read rejects. */
    failRead: new Set<bigint>(),
    rows: new Map<string, unknown>(),
  };
});

// viem's contract getEvents and watchEvent dispatch to these client actions.
vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPublicClient: () => ({
    // eth_getBlockByHash; a log's block hash is its block number (logsAt).
    request: ({ params: [blockHash] }: { params: [string] }) =>
      seam.failRead.has(BigInt(blockHash))
        ? Promise.reject(new Error("L1 read failed"))
        : Promise.resolve({
            timestamp: `0x${(1_700_000_000n + BigInt(blockHash) * 12n).toString(16)}`,
          }),
    readContract: ({ functionName }: { functionName: string }) =>
      functionName in seam.contractReads
        ? Promise.resolve(seam.contractReads[functionName])
        : Promise.reject(new Error(`no answer for ${functionName}`)),
    getContractEvents: ({
      address,
      eventName,
      fromBlock,
      toBlock,
    }: EventQuery & Range) => {
      const stream = `${address}.${eventName}`;
      seam.reads.push({ stream, fromBlock, toBlock });
      const to = toBlock === "finalized" ? seam.tip : toBlock;
      return Promise.resolve(
        (seam.chain.get(stream) ?? []).filter(
          ({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= to,
        ),
      );
    },
    watchContractEvent: ({
      address,
      eventName,
      fromBlock,
      onLogs,
    }: EventQuery & Watch) => {
      const stream = `${address}.${eventName}`;
      seam.watches.set(stream, [
        ...(seam.watches.get(stream) ?? []),
        { fromBlock, onLogs },
      ]);
      return () => undefined;
    },
  }),
}));
vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: (topic: string, payload: { l1BlockNumber: unknown }) => {
    const height = BigInt(String(payload.l1BlockNumber));
    if (seam.failPublish.has(height)) {
      return Promise.reject(new Error("publish rejected"));
    }
    seam.published.push(height);
    seam.publishedTypes.push(topic.split("__")[1]);
    return Promise.resolve();
  },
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
          where: (where: Parameters<typeof dialect.sqlToQuery>[0]) => ({
            limit: () => {
              const rowKey = key(table, dialect.sqlToQuery(where).params);
              seam.rowReads.push(rowKey);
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

afterAll(() => {
  vi.unstubAllEnvs();
});

const ADDRESSES = loadFixture("testnet", "node-info", "node-info").data.result
  .l1ContractAddresses;
const address = (name: keyof typeof ADDRESSES) => {
  const value = ADDRESSES[name];
  if (typeof value !== "string") {
    throw new Error(`node-info has no ${name}`);
  }
  return value;
};
const recorded = (name: string) =>
  loadFixture("testnet", "l1-log", name).data.log;
const proofVerified = recorded("proof-verified-33608");

// Stored before each test, above the rollup's genesis; also the finalized
// block when a live watcher starts, so it resumes after the stored height.
const H0 = 12_200_000n;
const TIP = H0 + 800n; // finalized tip: the first poll reads one 500-block chunk
const CHUNK_END = H0 + 501n;
const [B1, B2, B3] = [H0 + 100n, H0 + 200n, H0 + 300n];

// Built by production getL1Contracts over the fake client.
let contracts: AztecContracts;

// One representative per way a callback handles a failing log; the other
// event types of a family share its callback shape and its tracker calls.
const ROLLUP = {
  family: "rollup L2ProofVerified (skips an invalid log)",
  contract: "rollup" as const,
  eventName: "L2ProofVerified",
  template: proofVerified,
  watch: () => watchRollupL2ProofVerified({ contracts, latestHeight: H0 }),
};
const GOVERNANCE = {
  family: "governance GovernanceProposerUpdated (batch throws)",
  contract: "governance" as const,
  eventName: "GovernanceProposerUpdated",
  // Hand-made: the callback reads only the args and the log's position.
  template: {
    ...proofVerified,
    address: address("governanceAddress"),
    eventName: "GovernanceProposerUpdated",
    args: {
      governanceProposer: getAddress(address("governanceProposerAddress")),
    },
  },
  watch: () =>
    watchGovernanceStructuredEvent({
      contract: contracts.governance,
      contractName: "governance",
      eventName: "GovernanceProposerUpdated",
      latestHeight: H0,
      callbacksFactory: governanceProposerUpdatedEventCallbacks,
    }),
};
const GENERIC = {
  family: "generic rollup ValidatorQueued (batch throws, dedupes)",
  contract: "rollup" as const,
  eventName: "ValidatorQueued",
  template: recorded("rollup-validator-queued"),
  watch: () =>
    watchContractEventsGeneric({
      name: "rollup",
      contract: contracts.rollup,
      latestHeight: H0,
    }),
};
type Family = typeof ROLLUP | typeof GOVERNANCE | typeof GENERIC;
const DEPOSIT = {
  contract: "feeJuicePortal" as const,
  eventName: "DepositToAztecPublic",
  template: recorded("deposit-to-aztec-public"),
};

// How the middle log of [B1, X, B3] fails, and at which block.
const PUBLISH = {
  kind: "publish",
  at: B2,
  failing: seam.failPublish,
  message: "publish rejected",
};
// Block timestamps are cached for the module, so the read fails at a block no other case reads.
const L1_READ = {
  kind: "L1 read",
  at: B2 + 1n,
  failing: seam.failRead,
  message: "L1 read failed",
};

// The generic dedupe is module-level, so every log gets a fresh logIndex.
let nextLogIndex = 0;
const logsAt = (f: Family | typeof DEPOSIT, heights: bigint[]) =>
  heights.map((blockNumber) => ({
    ...f.template,
    blockNumber,
    blockHash: pad(toHex(blockNumber), { size: 32 }),
    logIndex: nextLogIndex++,
  }));
const stream = (f: Family | typeof DEPOSIT) =>
  `${contracts[f.contract].address}.${f.eventName}`;
// Every watcher started on the stream receives the logs, as each polls the node.
const deliver = async (f: Family | typeof DEPOSIT, logs: Log[]) => {
  seam.watches.get(stream(f))?.forEach(({ onLogs }) => onLogs(logs));
  // onLogs is fire-and-forget; every fake settles in microtasks.
  await new Promise((resolve) => setImmediate(resolve));
};
const heightKey = (f: Family | typeof DEPOSIT) =>
  [
    "heights",
    f.contract,
    contracts[f.contract].address,
    f === GENERIC ? `${f.eventName}(generic)` : f.eventName,
  ].join("|");
const stored = (f: Family) => {
  const row = seam.rows.get(heightKey(f)) as Row | undefined;
  if (!row) {
    throw new Error(`no stored height for ${f.family}`);
  }
  return row;
};
const readsOf = (f: Family) =>
  seam.reads
    .filter((read) => read.stream === stream(f))
    .map(({ fromBlock, toBlock }) => ({ fromBlock, toBlock }));
const poll = () => getAllContractsEvents({ contracts, latestHeight: TIP });
const watchAll = () => watchAllContractsEvents({ contracts, latestHeight: H0 });
const watchedFrom = (f: Family) =>
  seam.watches.get(stream(f))?.at(-1)?.fromBlock;
// A generic stream reads its own stored row, named `<event>(generic)`.
const genericRowsRead = async (run: () => Promise<unknown>) => {
  seam.rowReads.splice(0);
  await run();
  return seam.rowReads.filter((rowKey) => rowKey.endsWith("(generic)")).sort();
};

beforeAll(async () => {
  initClient();
  seam.rows.set("l1ContractAddresses|TESTNET", { addresses: ADDRESSES });
  seam.contractReads = {
    getGovernance: getAddress(address("governanceAddress")),
    governanceProposer: getAddress(address("governanceProposerAddress")),
  };
  contracts = await getL1Contracts();
});

beforeEach(() => {
  seam.tip = TIP;
  seam.chain.clear();
  seam.reads.splice(0);
  seam.watches.clear();
  seam.published.splice(0);
  seam.publishedTypes.splice(0);
  seam.failPublish.clear();
  seam.failRead.clear();
  for (const f of [ROLLUP, GOVERNANCE, GENERIC, DEPOSIT]) {
    seam.rows.set(heightKey(f), {
      latestPendingHeight: H0,
      latestFinalizedHeight: H0,
    });
  }
});

// The stored height is the tracker's, the poller's range override and the
// callback's together; a callback with a stub tracker shows none of the first two.
describe("finalized poller heights", () => {
  // Catches a batch that never stores its height, so the backfill never advances.
  it.each([ROLLUP, GOVERNANCE, GENERIC])(
    "$family: a delivered batch stores the end of the range it read and the next poll starts after it",
    async (f) => {
      seam.chain.set(stream(f), logsAt(f, [B1, B2, B3]));
      await poll();
      expect(seam.published).toEqual([B1, B2, B3]);
      expect(stored(f).latestFinalizedHeight).toBe(CHUNK_END);
      await poll();
      expect(stored(f).latestFinalizedHeight).toBe(TIP);
      expect(readsOf(f)).toEqual([
        { fromBlock: H0 + 1n, toBlock: CHUNK_END },
        { fromBlock: CHUNK_END + 1n, toBlock: TIP },
      ]);
    },
  );

  // Catches a range asked up to the finalized tag: behind an endpoint that
  // balances requests over several nodes, the node answering the log read can
  // resolve it below the finalized block the poll read first and stores.
  it.each([ROLLUP, GOVERNANCE, GENERIC])(
    "$family: a log past the finalized block of the node answering the log read is still delivered",
    async (f) => {
      seam.rows.set(heightKey(f), {
        latestPendingHeight: CHUNK_END,
        latestFinalizedHeight: CHUNK_END,
      });
      const lagging = TIP - 32n;
      seam.tip = lagging;
      seam.chain.set(stream(f), logsAt(f, [lagging + 1n]));
      await poll();
      seam.tip = TIP;
      await poll();
      expect(seam.published).toEqual([lagging + 1n]);
      expect(stored(f).latestFinalizedHeight).toBe(TIP);
    },
  );

  // Catches a failed publish or L1 read that leaves its log outside every later poll's range.
  it.each([
    { f: ROLLUP, failure: PUBLISH },
    { f: ROLLUP, failure: L1_READ },
    { f: GOVERNANCE, failure: PUBLISH },
    { f: GENERIC, failure: PUBLISH },
  ])(
    "$f.family: the next poll re-reads and delivers a log whose $failure.kind failed",
    async ({ f, failure }) => {
      seam.chain.set(stream(f), logsAt(f, [B1, failure.at, B3]));
      failure.failing.add(failure.at);
      await expect(poll()).rejects.toThrow(failure.message);
      expect(stored(f).latestFinalizedHeight).toBeLessThan(failure.at);
      failure.failing.clear();
      await poll();
      expect([...new Set(seam.published)]).toEqual([B1, failure.at, B3]);
      expect(stored(f).latestFinalizedHeight).toBe(CHUNK_END);
    },
  );

  // Catches an invalid log, which fails on every read, holding its stream back for good.
  it("rollup: a log that fails its schema is skipped and the stored height still advances", async () => {
    const [first, invalid, last] = logsAt(ROLLUP, [B1, B2, B3]);
    // No args: the missing checkpoint number and prover id fail the schema.
    seam.chain.set(stream(ROLLUP), [first, { ...invalid, args: {} }, last]);
    await poll();
    expect(seam.published).toEqual([B1, B3]);
    expect(stored(ROLLUP).latestFinalizedHeight).toBe(CHUNK_END);
  });

  // Catches a failing stream that keeps the streams polled after it from running.
  it("a stream whose poll rejects does not hold back the streams polled after it", async () => {
    seam.chain.set(stream(GOVERNANCE), logsAt(GOVERNANCE, [B2]));
    seam.chain.set(stream(GENERIC), logsAt(GENERIC, [B1, B3]));
    seam.failPublish.add(B2);
    await expect(poll()).rejects.toThrow("publish rejected");
    expect(seam.published).toEqual([B1, B3]);
    expect(stored(GENERIC).latestFinalizedHeight).toBe(CHUNK_END);
  });
});

describe("live watcher heights", () => {
  // Catches a pending height that never moves, so each restart re-watches from the old block.
  it.each([ROLLUP, GOVERNANCE, GENERIC])(
    "$family: a restarted watcher resumes after the last delivered log",
    async (f) => {
      await f.watch();
      expect(watchedFrom(f)).toBe(H0 + 1n);
      await deliver(f, logsAt(f, [B1, B2, B3]));
      expect(seam.published).toEqual([B1, B2, B3]);
      expect(stored(f).latestPendingHeight).toBe(B3);
      await f.watch();
      expect(watchedFrom(f)).toBe(B3 + 1n);
    },
  );
});

describe("generic contract events", () => {
  // Catches an event published as generic only live, so its rows never become finalized.
  it("the live watchers and the finalized poller read the same generic events", async () => {
    const live = await genericRowsRead(watchAll);
    expect(live.length).toBeGreaterThan(0);
    expect(await genericRowsRead(poll)).toEqual(live);
  });

  // Catches a second, generic copy of a deposit, or a deposit losing its structured frame.
  it("DepositToAztecPublic has no generic copy: a deposit is published once, as its structured event, live and finalized", async () => {
    seam.chain.set(stream(DEPOSIT), logsAt(DEPOSIT, [B1]));
    await poll();
    await watchAll();
    await deliver(DEPOSIT, logsAt(DEPOSIT, [B2]));
    expect(seam.published).toEqual([B1, B2]);
    expect(seam.publishedTypes).toEqual([
      "L1_FEE_JUICE_PORTAL_DEPOSIT_EVENT",
      "L1_FEE_JUICE_PORTAL_DEPOSIT_EVENT",
    ]);
  });
});
