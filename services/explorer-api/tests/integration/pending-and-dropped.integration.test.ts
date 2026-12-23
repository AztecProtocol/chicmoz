import {
  type DroppedTxsEvent,
  type PendingTxsEvent,
} from "@chicmoz-pkg/message-registry";
import {
  type ChicmozL2DroppedTx,
  type ChicmozL2PendingTx,
  type HexString,
  type PublicCallRequest,
} from "@chicmoz-pkg/types";
import { deliver, frameBytes, loadFixture } from "@chicmoz/test-harness";
import { BSON } from "bson";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BuiltBlock,
  buildBlock,
  freshTxHash,
  orderedEvent,
} from "./support/blocks.js";
import { loadChainReads } from "./support/chain.js";
import { loadChainLockProbes } from "./support/chain-lock.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

// `start()` runs here for what it does to the stored txs: it consumes nothing.
vi.mock("../../src/events/received/index.js", () => ({
  subscribeHandlers: vi.fn(),
}));
vi.mock("../../src/svcs/reconciliation/l2-block-reconciliation.js", () => ({
  runL2BlockReconciliationOnce: vi.fn(),
  startL2BlockReconciliation: vi.fn(),
}));
vi.mock(
  "../../src/svcs/reconciliation/governance-uri-reconciliation.js",
  () => ({
    runGovernanceUriReconciliationOnce: vi.fn(),
    startGovernanceUriReconciliation: vi.fn(),
  }),
);

let lastVersion = 1_000;
const freshVersion = () => ++lastVersion;

const droppedRow = (
  txHash: HexString,
  createdAsPendingAt = Date.now(),
): ChicmozL2DroppedTx => ({
  txHash,
  createdAsPendingAt,
  droppedAt: Date.now(),
  dropReason: "expired",
});

const INITIATOR = `0x${"00".repeat(31)}1a`;

const call: PublicCallRequest = {
  msgSender: `0x${"00".repeat(31)}0a`,
  contractAddress: `0x${"00".repeat(31)}0b`,
  isStaticCall: false,
  calldataHash: `0x${"00".repeat(31)}0c`,
  callType: "revertible",
  functionSelector: "0x0000000d",
};

// Whether a tx counts as mined decides every write here, so each one runs on
// the chain lock that canonical changes take.
describe("pending and dropped txs on a real database", () => {
  let api: ExplorerApiForTest;
  let reads: Awaited<ReturnType<typeof loadChainReads>>;
  let probes: Awaited<ReturnType<typeof loadChainLockProbes>>;
  let ordered: (b: BuiltBlock) => Promise<void>;
  let recorded: ChicmozL2PendingTx;
  let dropped: (
    txHash: HexString,
    createdAsPendingAt?: number,
  ) => Promise<void>;
  let pending: (
    txHash: HexString,
    fields?: Partial<ChicmozL2PendingTx>,
  ) => Promise<void>;
  let takeOffChain: (b: BuiltBlock) => Promise<void>;
  let isPending: (txHash: HexString) => Promise<boolean>;
  let minedFields: (txHash: HexString) => Promise<unknown>;
  let nbrOfCalls: (txHash: HexString) => Promise<number>;
  let storeDropped: (txHash: HexString) => Promise<void>;
  let sweep: () => Promise<number>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { blockHandler } = await import(
      "../../src/events/received/on-block/index.js"
    );
    const { droppedTxHandler } = await import(
      "../../src/events/received/on-dropped-txs.js"
    );
    const { pendingTxHandler } = await import(
      "../../src/events/received/on-pending-txs.js"
    );
    const { removeMinedDroppedTxs } = await import(
      "../../src/svcs/database/controllers/dropped-tx/remove.js"
    );
    const { storeDroppedTx } = await import(
      "../../src/svcs/database/controllers/dropped-tx/store.js"
    );
    const { l2Block, txEffect } = await import(
      "../../src/svcs/database/schema/l2block/index.js"
    );
    const { l2TxPublicCallRequest } = await import(
      "../../src/svcs/database/schema/l2public-call/index.js"
    );
    const { l2Tx } = await import(
      "../../src/svcs/database/schema/l2tx/index.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { eq } = await import("drizzle-orm");
    const db = getDb();
    reads = await loadChainReads();
    probes = await loadChainLockProbes();

    const {
      txs: [frameTx],
    } = (
      BSON.deserialize(
        frameBytes(
          loadFixture("local-network", "frame", "pending-txs-event-1"),
        ),
      ) as { data: PendingTxsEvent }
    ).data;
    if (!frameTx) {
      throw new Error("the recorded pending-txs frame holds no tx");
    }
    recorded = frameTx;
    ordered = (b) => deliver(blockHandler, orderedEvent(b));
    dropped = (txHash, createdAsPendingAt) =>
      deliver(droppedTxHandler, {
        txs: [droppedRow(txHash, createdAsPendingAt)],
      } satisfies DroppedTxsEvent);
    pending = (txHash, fields) =>
      deliver(pendingTxHandler, {
        txs: [{ ...recorded, ...fields, txHash }],
      } satisfies PendingTxsEvent);
    takeOffChain = async (b) => {
      await db
        .update(l2Block)
        .set({ orphan_timestamp: Date.now(), orphan_hasOrphanedParent: false })
        .where(eq(l2Block.hash, b.hash));
    };
    isPending = async (txHash) =>
      (
        await db
          .select({ txHash: l2Tx.txHash })
          .from(l2Tx)
          .where(eq(l2Tx.txHash, txHash))
      ).length > 0;
    minedFields = async (txHash) =>
      (
        await db
          .select({
            feePayer: txEffect.feePayer,
            feePaymentMethod: txEffect.feePaymentMethod,
            initiator: txEffect.initiator,
          })
          .from(txEffect)
          .where(eq(txEffect.txHash, txHash))
      )[0];
    nbrOfCalls = async (txHash) =>
      (
        await db
          .select({ txHash: l2TxPublicCallRequest.txHash })
          .from(l2TxPublicCallRequest)
          .where(eq(l2TxPublicCallRequest.txHash, txHash))
      ).length;
    storeDropped = (txHash) => storeDroppedTx(droppedRow(txHash));
    sweep = removeMinedDroppedTxs;
  });

  afterAll(async () => {
    await api?.close();
  });

  it("serializes a dropped tx's write with the block that includes it on the chain lock, so the tx ends mined", async () => {
    const tx = freshTxHash();
    const block = await buildBlock(1_000n, [tx], { version: freshVersion() });
    const deliveries: Promise<void>[] = [];

    const release = await probes.holdChainLock();
    try {
      deliveries.push(ordered(block));
      await probes.untilLockWaiters(1, "the block");
      deliveries.push(dropped(tx));
      await probes.untilLockWaiters(2, "the dropped-tx handler");
    } finally {
      await release();
      await Promise.all(deliveries);
    }

    expect(await reads.ownerOf(tx)).toBe(block.hash);
    expect(await reads.isDropped(tx)).toBe(false);
  });

  it("counts a tx as mined only while a canonical block holds it: a dropped tx an off-chain block holds is stored, a pending tx a canonical block holds is not", async () => {
    const version = freshVersion();
    const [mined, kept] = [freshTxHash(), freshTxHash()];
    const live = await buildBlock(2_000n, [mined], { version });
    const dead = await buildBlock(2_001n, [kept], { version, parent: live });
    await ordered(live);
    await ordered(dead);
    await takeOffChain(dead);

    await dropped(kept);
    await pending(mined);

    expect(await reads.isDropped(kept)).toBe(true);
    expect(await isPending(mined)).toBe(false);
  });

  it("stores a pending tx whose two public calls share their calldata", async () => {
    const tx = freshTxHash();

    await pending(tx, { publicCallRequests: [call, call] });

    expect(await isPending(tx)).toBe(true);
  });

  it("keeps a genuinely dropped tx through the start-up sweep, and removes the dropped row of a mined one", async () => {
    const version = freshVersion();
    const [mined, kept, lost] = [freshTxHash(), freshTxHash(), freshTxHash()];
    const live = await buildBlock(3_000n, [mined], { version });
    const dead = await buildBlock(3_001n, [kept], { version, parent: live });
    await ordered(live);
    await ordered(dead);
    await takeOffChain(dead);
    for (const tx of [mined, kept, lost]) {
      await storeDropped(tx);
    }

    await sweep();

    expect([
      await reads.isDropped(mined),
      await reads.isDropped(kept),
      await reads.isDropped(lost),
    ]).toEqual([false, true, true]);
  });

  // The listener publishes a pending tx once, and a block carries none of
  // these fields: what is lost here stays lost.
  it("gives a mined tx its pending event's fields and calls, across a restart and in either order of the event and the block", async () => {
    const [before, after] = [freshTxHash(), freshTxHash()];
    const fields = { initiator: INITIATOR, publicCallRequests: [call] };
    const block = await buildBlock(4_000n, [before, after], {
      version: freshVersion(),
    });
    const { start } = await import("../../src/start.js");

    await pending(before, fields);
    await start();
    expect(await isPending(before)).toBe(true);
    await ordered(block);
    await pending(after, fields);

    for (const tx of [before, after]) {
      expect(await minedFields(tx)).toEqual({
        feePayer: recorded.feePayer,
        feePaymentMethod: recorded.feePaymentMethod,
        initiator: INITIATOR,
      });
      expect(await nbrOfCalls(tx)).toBe(1);
      expect(await isPending(tx)).toBe(false);
    }
  });

  it("keeps the initiator a mined tx has, when a pending event without one comes after it or before it is mined again", async () => {
    const version = freshVersion();
    const tx = freshTxHash();
    const parent = await buildBlock(5_000n, [freshTxHash()], { version });
    const first = await buildBlock(5_001n, [tx], { version, parent });
    const replacing = await buildBlock(5_001n, [], { version, parent });
    const again = await buildBlock(5_002n, [tx], {
      version,
      parent: replacing,
    });
    const kept = expect.objectContaining({ initiator: INITIATOR }) as unknown;
    await ordered(parent);
    await pending(tx, { initiator: INITIATOR });
    await ordered(first);

    await pending(tx, { initiator: undefined });
    expect(await minedFields(tx)).toEqual(kept);

    await ordered(replacing);
    await pending(tx, { initiator: undefined });
    expect(await isPending(tx)).toBe(true);
    await ordered(again);
    expect(await reads.ownerOf(tx)).toBe(again.hash);
    expect(await minedFields(tx)).toEqual(kept);
  });

  // Pending and dropped events come on two topics, so in any order. `b1` and
  // `b2` are the times the listener saw the tx enter its mempool.
  const [b1, b2] = [1_795_000_000_000, 1_795_000_060_000];
  type Step = ["pending" | "dropped", number];
  it.each<[string, Step[], "pending" | "dropped"]>([
    [
      "a drop handled first",
      [
        ["dropped", b1],
        ["pending", b1],
      ],
      "dropped",
    ],
    [
      "a resubmission",
      [
        ["dropped", b1],
        ["pending", b2],
      ],
      "pending",
    ],
    [
      "a resubmission handled before the first drop",
      [
        ["pending", b1],
        ["pending", b2],
        ["dropped", b1],
      ],
      "pending",
    ],
    [
      "a late first submission between a resubmission and the first drop",
      [
        ["pending", b2],
        ["pending", b1],
        ["dropped", b1],
      ],
      "pending",
    ],
    [
      "a second drop before its submission",
      [
        ["dropped", b1],
        ["dropped", b2],
        ["pending", b2],
      ],
      "dropped",
    ],
    [
      "a late first drop between the second drop and its submission",
      [
        ["dropped", b2],
        ["dropped", b1],
        ["pending", b2],
      ],
      "dropped",
    ],
  ])("ends %s as the listener's last word", async (_name, steps, end) => {
    const tx = freshTxHash();
    for (const [event, birth] of steps) {
      await (event === "pending"
        ? pending(tx, { birthTimestamp: birth, publicCallRequests: [call] })
        : dropped(tx, birth));
    }

    expect({
      pending: await isPending(tx),
      dropped: await reads.isDropped(tx),
      calls: await nbrOfCalls(tx),
    }).toEqual({
      pending: end === "pending",
      dropped: end === "dropped",
      calls: end === "pending" ? 1 : 0,
    });
  });

  // A reorg writes the row with the database's times, which are later than the
  // birth of a tx the listener saw before this block was handled.
  it("lets the listener's events replace the dropped row a reorg wrote, whatever its times", async () => {
    const version = freshVersion();
    const [back, gone] = [freshTxHash(), freshTxHash()];
    const parent = await buildBlock(6_000n, [freshTxHash()], { version });
    const replaced = await buildBlock(6_001n, [back, gone], {
      version,
      parent,
    });
    const replacing = await buildBlock(6_001n, [], { version, parent });
    await ordered(parent);
    await ordered(replaced);
    await ordered(replacing);
    expect(await reads.isDropped(back)).toBe(true);

    await pending(back, { birthTimestamp: b1 });
    expect(await isPending(back)).toBe(true);
    expect(await reads.isDropped(back)).toBe(false);

    await dropped(gone, b1);
    await pending(gone, { birthTimestamp: b1 });
    expect(await isPending(gone)).toBe(false);
    expect(await reads.isDropped(gone)).toBe(true);
  });
});
