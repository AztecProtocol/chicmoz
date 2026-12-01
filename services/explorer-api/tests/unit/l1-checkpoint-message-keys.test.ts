import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { deliver } from "@chicmoz/test-harness";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { producerFrameData } from "../integration/support/recorded-blocks.js";

const seam = vi.hoisted(() => ({
  stored: [] as unknown[],
  order: [] as string[],
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("../../src/environment.js", () => ({ L2_NETWORK_ID: "TESTNET" }));
vi.mock("../../src/logger.js", () => ({ logger: seam.logger }));
vi.mock("../../src/svcs/database/controllers/l2block/add_l1_data.js", () => {
  const record = (row: unknown) => {
    seam.stored.push(row);
    return Promise.resolve();
  };
  return { addL1L2BlockProposed: record, addL1L2ProofVerified: record };
});
vi.mock(
  "../../src/svcs/database/controllers/l1/generic-contract-event/store.js",
  () => ({ store: () => Promise.resolve() }),
);
vi.mock("../../src/svcs/database/controllers/l2-checkpoint/place.js", () => ({
  placeCheckpointOfProposal: () => {
    seam.order.push("place");
    return Promise.resolve();
  },
}));
// Its real module reads the Redis environment on import.
vi.mock("../../src/svcs/cache/chain-revision.js", () => ({
  bumpChainRevision: () => Promise.resolve(),
}));

const { l1L2BlockProposedHandler, l1L2ProofVerifiedHandler } = await import(
  "../../src/events/received/on-l1-rollup-contract-events.js"
);

type Message = Record<string, unknown>;
const without = (message: Message, key: string): Message =>
  Object.fromEntries(Object.entries(message).filter(([k]) => k !== key));

// The committed producer frames carry both keys.
const TOPICS: [string, EventHandler, Message, bigint][] = [
  [
    "a proposal",
    l1L2BlockProposedHandler,
    producerFrameData(
      "checkpoint-proposed-33600",
      "L1_L2_BLOCK_PROPOSED_EVENT",
      "ethereum-listener",
    ) as Message,
    33600n,
  ],
  [
    "a proof",
    l1L2ProofVerifiedHandler,
    producerFrameData(
      "proof-verified-33608",
      "L1_L2_PROOF_VERIFIED_EVENT",
      "ethereum-listener",
    ) as Message,
    33608n,
  ],
];

beforeEach(() => {
  seam.stored.length = 0;
  seam.order.length = 0;
  vi.clearAllMocks();
});

// The placement can wait for the chain lock and then fill for seconds.
it("a proposal waits for a heartbeat before its placement, and fails when the heartbeat fails", async () => {
  const [, handler, frame] = TOPICS[0];
  const message = frame as ChicmozMessageBusPayload;
  await handler.cb(message, () => {
    seam.order.push("beat");
    return Promise.resolve();
  });
  expect(seam.order).toEqual(["beat", "place"]);

  seam.order.length = 0;
  await expect(
    handler.cb(message, () => Promise.reject(new Error("rebalancing"))),
  ).rejects.toThrow("rebalancing");
  expect(seam.order).toEqual([]);
});

describe.each(TOPICS)("%s message", (_what, handler, frame, number) => {
  const stores = async (message: Message) => {
    await deliver(handler, message as ChicmozMessageBusPayload);
    expect(seam.stored).toHaveLength(1);
    return seam.stored.pop() as Message;
  };

  it("stores the same row under the new key, the old key or both", async () => {
    const newKey = await stores(without(frame, "l2BlockNumber"));
    expect(newKey).toMatchObject({ checkpointNumber: number });
    expect(newKey).not.toHaveProperty("l2BlockNumber");
    expect(await stores(without(frame, "checkpointNumber"))).toEqual(newKey);
    expect(await stores(frame)).toEqual(newKey);
    expect(seam.logger.error).not.toHaveBeenCalled();
  });

  it("keeps the new key when the two disagree, and logs it", async () => {
    const newKey = await stores(without(frame, "l2BlockNumber"));
    expect(await stores({ ...frame, l2BlockNumber: "1" })).toEqual(newKey);
    expect(seam.logger.error).toHaveBeenCalledOnce();
  });
});
