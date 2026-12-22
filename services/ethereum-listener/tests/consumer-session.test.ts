import { loadFixture } from "@chicmoz/test-harness";
import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { encodeAbiParameters, toFunctionSelector } from "viem";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { type RpcCall, createFakeL1Node } from "./fake-l1-node.js";

const seam = vi.hoisted(() => {
  const nodeUrl = "http://l1-node.test/";
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", nodeUrl);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  return {
    nodeUrl,
    /** Each payload sent, and the live loop's start, in order. */
    done: [] as unknown[],
    /** Each warning and error logged. */
    complaints: [] as unknown[],
    /** Longer than the second between two heartbeats. */
    pause: () => new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  };
});

vi.mock("@chicmoz-pkg/message-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chicmoz-pkg/message-bus")>()),
  publishMessage: (_topic: string, payload: unknown) => {
    seam.done.push(payload);
    return seam.pause();
  },
}));
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  generateSvc: () => ({}),
  getDb: () => ({
    insert: () => ({
      values: () => ({ onConflictDoUpdate: seam.pause }),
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
  const drop = () => undefined;
  const keep = (message: unknown) => seam.complaints.push(message);
  return { logger: { debug: drop, info: drop, warn: keep, error: keep } };
});
vi.mock("../src/svcs/events-watcher/live-loop.js", () => ({
  createLiveLoop: () => ({ start: () => seam.done.push("live loop started") }),
}));

const { l1ContractAddresses } = loadFixture("testnet", "node-info", "node-info")
  .data.result;

const URI = "https://example.com/payload.md";
const addressOf = (prefix: string) => prefix.padEnd(42, "0");
// Of the second proposal only the original payload has a URI.
const PROPOSALS = ["0xa1", "0xa2"].map((prefix, i) => ({
  proposalId: String(i + 1),
  proposalAddress: addressOf(prefix),
  l1BlockNumber: "9000000",
}));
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
    "getOriginalPayload()": answer("address", addressOf("0xa3")),
  }).map(([signature, result]) => [toFunctionSelector(signature), result]),
);
const node = createFakeL1Node({
  url: seam.nodeUrl,
  call: (to, data) =>
    String(to) === PROPOSALS[1].proposalAddress &&
    data === toFunctionSelector("getURI()")
      ? undefined
      : ANSWERS.get(data),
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
  seam.complaints.splice(0);
  reads.clear();
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const EVENTS = {
  "chain info": {
    handler: () => handlers.connectedToAztec,
    event: () => ({ chainInfo: { l1ContractAddresses } }),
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
  "governance URI request": {
    handler: () => handlers.governanceUriRequestHandler,
    event: () => ({
      requestId: "request",
      requestedAt: Date.now(),
      reason: "manual",
      proposals: PROPOSALS,
    }),
    done: PROPOSALS.map(({ proposalId, proposalAddress }) => ({
      requestId: "request",
      proposalId,
      proposalAddress,
      uri: URI,
      resolvedAt: expect.any(Number) as number,
    })),
  },
};

// Catches a wait on the L1 node without a heartbeat: the broker drops the
// consumer, and the event is handled again.
it.each(["chain info", "governance URI request"] as const)(
  "%s: reads that outlast the session leave the consumer in its group, the event handled once",
  async (name) => {
    const { handler, event, done } = EVENTS[name];
    unanswered = 3;
    const delivery = deliver(handler(), event());

    expect(await settle(delivery)).toBeGreaterThan(SESSION_TIMEOUT_MS);
    await expect(delivery).resolves.toBeUndefined();
    expect(seam.done).toEqual(done);
  },
);

// Catches a step that starts for a consumer that lost its partition. Each row
// names the step under way when the heartbeat fails, and counts the L1 reads
// and the publishes begun by then.
it.each([
  ["chain info", "the address upsert", 0, 0],
  ["chain info", "the L1 reads", 7, 0],
  ["chain info", "the metadata publish", 7, 1],
  ["governance URI request", "proposal 1's read", 1, 0],
  ["governance URI request", "proposal 1's publish", 1, 1],
  ["governance URI request", "proposal 2's read at its block", 2, 1],
  ["governance URI request", "proposal 2's read at the latest block", 3, 1],
  ["governance URI request", "proposal 2's original payload read", 4, 1],
] as const)(
  "%s: when the heartbeat fails during %s, nothing else starts and the handler rejects",
  async (name, _step, readsBegun, publishesBegun) => {
    const { handler, event } = EVENTS[name];
    unanswered = 1;
    const lost = new Error("the group is rebalancing");
    const handled = handler().cb(event() as never, () =>
      reads.size < readsBegun || seam.done.length < publishesBegun
        ? Promise.resolve()
        : Promise.reject(lost),
    );

    await settle(handled);
    await expect(handled).rejects.toBe(lost);
    expect(reads.size).toBe(readsBegun);
    expect(seam.done).toHaveLength(publishesBegun);
    expect(seam.complaints).toEqual([]);
  },
);
