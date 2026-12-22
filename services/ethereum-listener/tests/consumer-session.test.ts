import { loadFixture } from "@chicmoz/test-harness";
import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { encodeAbiParameters, toFunctionSelector } from "viem";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type RpcCall, createFakeL1Node } from "./fake-l1-node.js";

const seam = vi.hoisted(() => {
  const nodeUrl = "http://l1-node.test/";
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", nodeUrl);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  // `done`: each payload published, and the live loop's start, in order.
  return { nodeUrl, done: [] as unknown[] };
});

vi.mock("@chicmoz-pkg/message-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chicmoz-pkg/message-bus")>()),
  publishMessage: (_topic: string, payload: unknown) => {
    seam.done.push(payload);
    return Promise.resolve();
  },
}));
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  generateSvc: () => ({}),
  getDb: () => ({
    insert: () => ({
      values: () => ({ onConflictDoUpdate: () => Promise.resolve() }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([{ addresses: l1ContractAddresses }]),
        }),
      }),
    }),
  }),
}));
vi.mock("../src/logger.js", () => {
  const log = () => undefined;
  return { logger: { debug: log, info: log, warn: log, error: log } };
});
vi.mock("../src/svcs/events-watcher/live-loop.js", () => ({
  createLiveLoop: () => ({ start: () => seam.done.push("live loop started") }),
}));

const { l1ContractAddresses } = loadFixture("testnet", "node-info", "node-info")
  .data.result;

const URI = "https://example.com/payload.md";
const answer = (type: string, value: unknown) =>
  encodeAbiParameters([{ type }], [value]);
const ANSWERS = new Map(
  Object.entries({
    "symbol()": answer("string", "STK"),
    "decimals()": answer("uint8", 18),
    "getEpochDuration()": answer("uint256", 32n),
    "getSlotDuration()": answer("uint256", 72n),
    "getGenesisTime()": answer("uint256", 1_795_000_000n),
    "getGovernance()": answer("address", l1ContractAddresses.governanceAddress),
    "governanceProposer()": answer(
      "address",
      l1ContractAddresses.governanceProposerAddress,
    ),
    "getURI()": answer("string", URI),
  }).map(([signature, result]) => [toFunctionSelector(signature), result]),
);
const node = createFakeL1Node({
  url: seam.nodeUrl,
  call: (_to, data) => ANSWERS.get(data),
});

/** Requests of each read that the node leaves unanswered before it answers. */
let unanswered: number;
/** How many requests each read has made. */
const reads = new Map<string, number>();
const slowFetch = (...[input, init]: Parameters<typeof fetch>) => {
  const { method, params } = JSON.parse(String(init?.body)) as RpcCall;
  const read = JSON.stringify([method, params]);
  const requests = (reads.get(read) ?? 0) + 1;
  reads.set(read, requests);
  return requests > unanswered
    ? node.fetch(input, init)
    : new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
};

// KafkaJS's default, which the bus keeps.
const SESSION_TIMEOUT_MS = 30_000;

/**
 * One delivery, as the bus and KafkaJS make it: when it rejects, the event is
 * delivered again. The broker drops a member it has not heard from for the
 * session timeout.
 */
const deliver = async (handler: EventHandler, event: unknown) => {
  let heardAt = Date.now();
  const heartbeat = () => {
    if (Date.now() - heardAt > SESSION_TIMEOUT_MS) {
      return Promise.reject(
        new Error("The coordinator is not aware of this member"),
      );
    }
    heardAt = Date.now();
    return Promise.resolve();
  };
  await handler.cb(event as never, heartbeat);
  await heartbeat();
};

/** Moves the clock until `work` settles; resolves how long that took. */
const settle = async (work: Promise<unknown>) => {
  const startedAt = Date.now();
  let settled = false;
  const onSettled = () => {
    settled = true;
  };
  work.then(onSettled, onSettled);
  while (!settled) {
    if (Date.now() - startedAt > 10 * 60_000) {
      throw new Error("still running after 10 minutes");
    }
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return Date.now() - startedAt;
};

let handlers: typeof import("../src/events/received/index.js");

beforeEach(async () => {
  vi.stubGlobal("fetch", slowFetch);
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  // The live loop starts once per process.
  vi.resetModules();
  const { initClient } = await import("../src/network-client/client/index.js");
  initClient();
  handlers = await import("../src/events/received/index.js");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  seam.done.splice(0);
  reads.clear();
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const PROPOSALS = ["0xa1", "0xa2"].map((prefix, i) => ({
  proposalId: String(i + 1),
  proposalAddress: prefix.padEnd(42, "0"),
  l1BlockNumber: "9000000",
}));

describe.each([
  {
    name: "chain info",
    handler: () => handlers.connectedToAztec,
    event: () => ({ chainInfo: { l1ContractAddresses } }),
    readsAtOnce: 7,
    done: [
      {
        chainInfo: {
          l1ContractAddresses,
          stakingAssetSymbol: "STK",
          stakingAssetDecimals: 18,
          feeJuiceSymbol: "STK",
          feeJuiceDecimals: 18,
          epochDuration: 32,
          slotDuration: 72,
          genesisTime: 1_795_000_000,
        },
      },
      "live loop started",
    ],
  },
  {
    name: "governance URI request",
    handler: () => handlers.governanceUriRequestHandler,
    event: () => ({
      requestId: "request",
      requestedAt: Date.now(),
      reason: "manual",
      proposals: PROPOSALS,
    }),
    readsAtOnce: 1,
    done: PROPOSALS.map(({ proposalId, proposalAddress }) => ({
      requestId: "request",
      proposalId,
      proposalAddress,
      uri: URI,
      resolvedAt: expect.any(Number) as number,
    })),
  },
])(
  "$name, while the L1 node is slow",
  ({ handler, event, readsAtOnce, done }) => {
    // Catches a wait on the L1 node without a heartbeat: the broker drops the
    // consumer, and the event is handled again.
    it("reads that outlast the session leave the consumer in its group, the event handled once", async () => {
      unanswered = 3;
      const delivery = deliver(handler(), event());

      expect(await settle(delivery)).toBeGreaterThan(SESSION_TIMEOUT_MS);
      await expect(delivery).resolves.toBeUndefined();
      expect(seam.done).toEqual(done);
    });

    // Catches work that goes on for a consumer that lost its partition.
    it.each([
      { ending: "are answered", requests: 3 },
      { ending: "fail", requests: Infinity },
    ])(
      "after a failed heartbeat it rejects once the reads under way $ending, with no read started and nothing published",
      async ({ requests }) => {
        unanswered = requests;
        const lost = new Error("the group is rebalancing");
        const handled = handler().cb(event() as never, () =>
          Promise.reject(lost),
        );

        await settle(handled);
        await expect(handled).rejects.toBe(lost);
        expect(reads.size).toBe(readsAtOnce);
        expect(seam.done).toEqual([]);
      },
    );
  },
);
