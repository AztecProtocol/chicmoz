import { L2Block } from "@aztec-labs/stdlib/block";
import { type EventHandler } from "@chicmoz-pkg/message-bus";
import {
  type ChicmozMessageBusPayload,
  type NewBlockEvent,
} from "@chicmoz-pkg/message-registry";
import { type HexString } from "@chicmoz-pkg/types";
import { deliver } from "@chicmoz/test-harness";
import { type SQL, sql } from "drizzle-orm";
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
  type BuiltBlock,
  buildBlock,
  freshTxHash,
  orderedEvent,
} from "./support/blocks.js";
import { loadChainLockProbes } from "./support/chain-lock.js";
import {
  seedCheckpointChain,
  seededPlacement,
} from "./support/checkpoint-chain.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";
import {
  producerFrameData,
  recordedBlocks,
} from "./support/recorded-blocks.js";

type FillModule =
  typeof import("../../src/svcs/database/controllers/l2-checkpoint/place.js");
type Label = [checkpoint: number, index: number] | null;
type Placed = BuiltBlock & { label: [number, number] };

// The recorded proposal of checkpoint 33600, under the new key only; its
// contract is the rollup this file's chain info names.
const RECORDED_PROPOSAL = Object.fromEntries(
  Object.entries(
    producerFrameData(
      "checkpoint-proposed-33600",
      "L1_L2_BLOCK_PROPOSED_EVENT",
      "ethereum-listener",
    ) as Record<string, unknown>,
  ).filter(([key]) => key !== "l2BlockNumber"),
);
const ROLLUP = String(RECORDED_PROPOSAL.l1ContractAddress);
const TESTNET = recordedBlocks("testnet");

describe("the checkpoint history fill", () => {
  let api: ExplorerApiForTest;
  let execute: (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>;
  let storeEvent: (event: NewBlockEvent) => Promise<void>;
  let storeBlock: (b: BuiltBlock, proposedTip?: number) => Promise<void>;
  let proposalHandler: EventHandler;
  let addProposal: (row: {
    checkpointNumber: bigint;
    archive: string;
    isFinalized: boolean;
  }) => Promise<void>;
  let fill: () => ReturnType<FillModule["fillCheckpoints"]>;
  let fillWithin: (
    from: bigint,
    to: bigint,
  ) => ReturnType<FillModule["fillCheckpoints"]>;
  let fillAtStartUp: FillModule["fillCheckpointsAtStartUp"];
  let logged: (level: "info" | "warn" | "error") => string[];
  let lock: Awaited<ReturnType<typeof loadChainLockProbes>>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    lock = await loadChainLockProbes();
    const { blockHandler } = await import(
      "../../src/events/received/on-block/index.js"
    );
    storeEvent = (event) => deliver(blockHandler, event);
    storeBlock = (b, proposedTip) => storeEvent(orderedEvent(b, proposedTip));
    ({ l1L2BlockProposedHandler: proposalHandler } = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    ));
    const { addL1L2BlockProposed } = await import(
      "../../src/svcs/database/controllers/l2block/add_l1_data.js"
    );
    addProposal = (row) =>
      addL1L2BlockProposed({
        l1ContractAddress: ROLLUP,
        l1BlockNumber: 1000n + row.checkpointNumber,
        l1BlockHash: `0x${"ab".repeat(32)}`,
        l1BlockTimestamp: 1795107396000,
        l1TransactionHash: `0x${"cd".repeat(32)}`,
        ...row,
      });
    const { withChainLock } = await import(
      "../../src/svcs/database/controllers/chain-lock.js"
    );
    const place = await import(
      "../../src/svcs/database/controllers/l2-checkpoint/place.js"
    );
    fill = () => withChainLock((dbTx) => place.fillCheckpoints(dbTx));
    fillWithin = (from, to) =>
      withChainLock((dbTx) => place.fillCheckpoints(dbTx, { from, to }));
    fillAtStartUp = place.fillCheckpointsAtStartUp;
    const { storeChainInfo } = await import(
      "../../src/svcs/database/controllers/l2/chain-info/store.js"
    );
    await storeChainInfo({
      ...chainInfoEvent.chainInfo,
      l1ContractAddresses: {
        ...chainInfoEvent.chainInfo.l1ContractAddresses,
        rollupAddress: ROLLUP,
      },
    });
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    execute = (query) => getDb().execute(query);
    const { logger } = await import("../../src/logger.js");
    const spies = {
      info: vi.spyOn(logger, "info"),
      warn: vi.spyOn(logger, "warn"),
      error: vi.spyOn(logger, "error"),
    };
    logged = (level) => spies[level].mock.calls.map((args) => args.join(" "));
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await execute(sql`TRUNCATE "l2Block", l1_l2_block_proposed CASCADE`);
  });

  afterAll(async () => {
    await api?.close();
  });

  /**
   * Linked blocks from `from`, one checkpoint per entry of `sizes` with that
   * many blocks, each with its native placement: checkpoints count up from
   * `checkpoint`, two slots apart.
   */
  const buildCheckpoints = async (
    sizes: number[],
    { from = 1n, checkpoint = 1 }: { from?: bigint; checkpoint?: number } = {},
  ): Promise<Placed[]> => {
    const blocks: Placed[] = [];
    for (const [g, size] of sizes.entries()) {
      for (let index = 0; index < size; index++) {
        const built = await buildBlock(
          from + BigInt(blocks.length),
          [freshTxHash()],
          {
            parent: blocks.at(-1),
            slotNumber: 100 + 2 * (checkpoint + g),
            checkpointNumber: checkpoint + g,
            indexWithinCheckpoint: index,
          },
        );
        blocks.push({ ...built, label: [checkpoint + g, index] });
      }
    }
    return blocks;
  };

  const storeAll = async (blocks: BuiltBlock[]) => {
    const tip = Number(blocks.at(-1)?.height ?? 0);
    for (const b of blocks) {
      await storeBlock(b, tip);
    }
  };

  const hashes = (blocks: { hash: HexString }[]) =>
    sql.join(
      blocks.map((b) => sql`${b.hash}`),
      sql`, `,
    );

  /** As stored before blocks carried their checkpoint fields. */
  const forget = (blocks: { hash: HexString }[]) =>
    execute(
      sql`UPDATE "l2Block" SET checkpoint_number = NULL, index_within_checkpoint = NULL WHERE hash IN (${hashes(blocks)})`,
    );

  const labelsOf = async (blocks: { hash: HexString }[]): Promise<Label[]> => {
    const { rows } = await execute(
      sql`SELECT hash, checkpoint_number::int AS n, index_within_checkpoint AS i FROM "l2Block" WHERE hash IN (${hashes(blocks)})`,
    );
    const byHash = new Map(rows.map((r) => [r.hash, r]));
    return blocks.map((b) => {
      const row = byHash.get(b.hash);
      return row?.n === null || row?.n === undefined
        ? null
        : [Number(row.n), Number(row.i)];
    });
  };

  /** Finalized proposals carrying each checkpoint's last block's archive root. */
  const proposeEach = async (blocks: Placed[]) => {
    const last = new Map(blocks.map((b) => [b.label[0], b]));
    for (const [checkpointNumber, b] of last) {
      await addProposal({
        checkpointNumber: BigInt(checkpointNumber),
        archive: b.archive.root.toString(),
        isFinalized: true,
      });
    }
  };

  const sendProposal = (
    checkpointNumber: number,
    archive: string,
    isFinalized: boolean,
  ) =>
    deliver(proposalHandler, {
      ...RECORDED_PROPOSAL,
      checkpointNumber: String(checkpointNumber),
      archive,
      l1BlockNumber: String(2000 + checkpointNumber + (isFinalized ? 0 : 1)),
      isFinalized,
    } as unknown as ChicmozMessageBusPayload);

  describe("on the recorded checkpoint 33600", () => {
    const recorded = TESTNET.map(({ event, expected }) => ({
      event,
      expected,
      hash: expected.hash as HexString,
    }));

    // The block below the six, with its fields stored: an anchor for them.
    const storeRecorded = async (skip?: number) => {
      const first = L2Block.fromBuffer(
        Buffer.from(recorded[0].event.block ?? "", "hex"),
      );
      const { globalVariables } = first.header;
      const parent = await buildBlock(
        BigInt(globalVariables.blockNumber) - 1n,
        [freshTxHash()],
        {
          version: globalVariables.version.toNumber(),
          archive: first.header.lastArchive,
          slotNumber: Number(globalVariables.slotNumber) - 1,
          checkpointNumber: recorded[0].expected.checkpointNumber - 1,
          indexWithinCheckpoint: 0,
        },
      );
      await storeBlock(parent);
      const stored = recorded.filter((b) => b.expected.height !== skip);
      for (const { event } of stored) {
        await storeEvent(event);
      }
      await addProposal({
        checkpointNumber: BigInt(String(RECORDED_PROPOSAL.checkpointNumber)),
        archive: String(RECORDED_PROPOSAL.archive),
        isFinalized: true,
      });
      await forget(stored);
      return stored;
    };

    it("restores the six blocks' native labels after they are set to NULL", async () => {
      const stored = await storeRecorded();
      expect(await labelsOf(stored)).toEqual(stored.map(() => null));
      expect(await fill()).toMatchObject({ written: 6 });
      expect(await labelsOf(stored)).toEqual(
        stored.map(({ expected }) => [
          expected.checkpointNumber,
          expected.indexWithinCheckpoint,
        ]),
      );
    });

    it("leaves a group with a gap untouched", async () => {
      const stored = await storeRecorded(46974);
      expect(await fill()).toMatchObject({ written: 0 });
      expect(await labelsOf(stored)).toEqual(stored.map(() => null));
    });
  });

  it("places nothing on two invented proposals with real archive roots and consecutive wrong numbers", async () => {
    const blocks = await buildCheckpoints([1, 1, 1]);
    await storeAll(blocks);
    await forget(blocks);
    await proposeEach(blocks.slice(0, 1));
    for (const [n, b] of [
      [7, blocks[1]],
      [8, blocks[2]],
    ] as const) {
      await addProposal({
        checkpointNumber: BigInt(n),
        archive: b.archive.root.toString(),
        isFinalized: true,
      });
    }
    expect(await fill()).toMatchObject({ written: 1, unconfirmed: 2 });
    expect(await labelsOf(blocks)).toEqual([[1, 0], null, null]);
  });

  it("places nothing in a run with no anchor, and counts its blocks in the log", async () => {
    const blocks = await buildCheckpoints([1, 2], { from: 5n, checkpoint: 4 });
    await storeAll(blocks);
    await forget(blocks);
    await proposeEach(blocks);
    await fillAtStartUp();
    expect(await labelsOf(blocks)).toEqual([null, null, null]);
    expect(logged("info")).toContainEqual(
      expect.stringContaining(
        "labelled 0; left without a label: 3 in runs with no anchor or a count past the bigint maximum,",
      ),
    );
    expect(logged("info")).toContainEqual(
      "3 canonical blocks have no checkpoint after the start-up fill",
    );
  });

  it("places a group next to an unconfirmed group", async () => {
    const blocks = await buildCheckpoints([1, 1, 2, 1]);
    await storeAll(blocks);
    await forget(blocks);
    await proposeEach(blocks.filter((b) => b.label[0] !== 2));
    expect(await fill()).toMatchObject({ written: 4, unconfirmed: 1 });
    expect(await labelsOf(blocks)).toEqual([
      [1, 0],
      null,
      [3, 0],
      [3, 1],
      [4, 0],
    ]);
  });

  it("splits a run at a missing parent link", async () => {
    const blocks = await buildCheckpoints([1, 1, 1, 1]);
    await storeAll(blocks);
    await forget(blocks);
    await proposeEach(blocks);
    await execute(
      sql`UPDATE last_archive SET root = ${`0x${"ee".repeat(32)}`} WHERE header_id = (SELECT id FROM header WHERE block_hash = ${blocks[2].hash})`,
    );
    expect(await fill()).toMatchObject({ written: 2, noAnchor: 2 });
    expect(await labelsOf(blocks)).toEqual([[1, 0], [2, 0], null, null]);
  });

  it("places, on a second run, a group that a late block completed", async () => {
    const blocks = await buildCheckpoints([1, 1, 1, 1]);
    const late = blocks[2];
    const early = blocks.filter((b) => b !== late);
    await storeAll(early);
    await forget(early);
    await proposeEach(blocks);
    expect(await fill()).toMatchObject({ written: 2, noAnchor: 1 });
    expect(await labelsOf(blocks)).toEqual([[1, 0], [2, 0], null, null]);

    await storeBlock(late, Number(blocks[3].height));
    expect(await fill()).toMatchObject({ written: 1 });
    expect(await labelsOf(blocks)).toEqual(blocks.map((b) => b.label));
  });

  it("logs a higher anchor that disagrees with the count and still places the groups below it", async () => {
    const blocks = await buildCheckpoints([1, 1, 1, 1, 2]);
    const wrong = blocks[4];
    await storeAll(blocks);
    await forget(blocks.filter((b) => b !== wrong));
    await execute(
      sql`UPDATE "l2Block" SET checkpoint_number = 9, index_within_checkpoint = 0 WHERE hash = ${wrong.hash}`,
    );
    await proposeEach(blocks);
    await fillAtStartUp();
    expect(await labelsOf(blocks)).toEqual([
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [9, 0],
      null,
    ]);
    expect(logged("warn")).toContainEqual(
      expect.stringContaining(
        `1 stored labels differ from the chain's count, their groups left alone; first 1: height ${wrong.height} stored 9/0, counted 5/0`,
      ),
    );
  });

  it("places a run beside one whose stored label would carry the count past the bigint maximum", async () => {
    const healthy = await buildCheckpoints([1, 1]);
    const overflowing = await buildCheckpoints([1, 1], {
      from: 10n,
      checkpoint: 3,
    });
    await storeAll([...healthy, ...overflowing]);
    await forget([...healthy, ...overflowing]);
    await execute(
      sql`UPDATE "l2Block" SET checkpoint_number = 9223372036854775807, index_within_checkpoint = 0 WHERE hash = ${overflowing[0].hash}`,
    );
    await proposeEach(healthy);
    expect(await fill()).toMatchObject({ written: 2, noAnchor: 1 });
    expect(await labelsOf(healthy)).toEqual(healthy.map((b) => b.label));
  });

  it("within heights, places a group that ends at the upper one and leaves alone a group that goes on above it", async () => {
    const blocks = await buildCheckpoints([1, 3]);
    await storeAll(blocks);
    await forget(blocks);
    // Above the heights, in the same slot: a label the full fill would refuse.
    await execute(
      sql`UPDATE "l2Block" SET checkpoint_number = 9, index_within_checkpoint = 2 WHERE hash = ${blocks[3].hash}`,
    );
    for (const [n, b] of [
      [1n, blocks[0]],
      [2n, blocks[2]],
    ] as const) {
      await addProposal({
        checkpointNumber: n,
        archive: b.archive.root.toString(),
        isFinalized: true,
      });
    }
    expect(await fillWithin(1n, 1n)).toMatchObject({ written: 1 });
    expect(await fillWithin(1n, 3n)).toMatchObject({
      written: 0,
      highestGroup: 2,
    });
    expect(await labelsOf(blocks)).toEqual([[1, 0], null, null, [9, 2]]);
  });

  it("gives no label to a block orphaned before the fill runs", async () => {
    const blocks = await buildCheckpoints([1, 1, 1]);
    await storeAll(blocks);
    // The listener's tip falls back to height 2: block 3 leaves the chain.
    await storeBlock(blocks[1], 2);
    await forget(blocks);
    await proposeEach(blocks);
    expect(await fill()).toMatchObject({ written: 2 });
    expect(await labelsOf(blocks)).toEqual([[1, 0], [2, 0], null]);
  });

  it("waits for the chain lock before it reads or writes a block", async () => {
    const blocks = await buildCheckpoints([1, 1]);
    await storeAll(blocks);
    await forget(blocks);
    await proposeEach(blocks);
    const release = await lock.holdChainLock();
    let filled: Promise<void> | undefined;
    try {
      filled = fillAtStartUp();
      await lock.untilLockWaiters(1, "the start-up fill");
      expect(await labelsOf(blocks)).toEqual([null, null]);
    } finally {
      await release();
    }
    await filled;
    expect(await labelsOf(blocks)).toEqual(blocks.map((b) => b.label));
  });

  describe("per proposal", () => {
    it("places nothing on a proposal that is not finalized, and places on its finalized delivery", async () => {
      const blocks = await buildCheckpoints([1, 2]);
      await storeAll(blocks);
      await forget(blocks);
      await proposeEach(blocks.slice(0, 1));
      await sendProposal(2, blocks[2].archive.root.toString(), false);
      expect(await labelsOf(blocks)).toEqual([null, null, null]);
      await fill();
      expect(await labelsOf(blocks)).toEqual([[1, 0], null, null]);
      await sendProposal(2, blocks[2].archive.root.toString(), true);
      expect(await labelsOf(blocks)).toEqual(blocks.map((b) => b.label));
    });

    it("places a slot whose last block has its fields and whose first blocks have none", async () => {
      const blocks = await buildCheckpoints([1, 3]);
      await storeAll(blocks);
      await forget(blocks.slice(0, 3));
      await proposeEach(blocks.slice(0, 1));
      await sendProposal(2, blocks[3].archive.root.toString(), true);
      expect(await labelsOf(blocks)).toEqual(blocks.map((b) => b.label));
    });

    it("logs a finalized proposal whose block carries another number, and places nothing", async () => {
      const blocks = await buildCheckpoints([1, 2]);
      await storeAll(blocks);
      await forget(blocks.slice(0, 2));
      await execute(
        sql`UPDATE "l2Block" SET checkpoint_number = 5 WHERE hash = ${blocks[2].hash}`,
      );
      await proposeEach(blocks.slice(0, 1));
      await sendProposal(2, blocks[2].archive.root.toString(), true);
      expect(await labelsOf(blocks)).toEqual([null, null, [5, 1]]);
      expect(logged("error")).toContainEqual(
        expect.stringContaining(
          `CHECKPOINT_NUMBER_MISMATCH: finalized proposal 2 carries the archive root of block 3 (${blocks[2].hash}), stored under checkpoint 5`,
        ),
      );
    });

    it("fills the heights within 2,304 of the proposal's block from an anchor among them, skipping the group the window cuts", async () => {
      const version = 4242;
      const blocks = 5000;
      const labelledFrom = 4001;
      await seedCheckpointChain({
        version,
        blocks,
        rollupAddress: ROLLUP,
        labelledFrom,
      });
      const { rows } = await execute(
        sql`SELECT height::int, checkpoint_number::int AS n, index_within_checkpoint AS i FROM ${seededPlacement(blocks)} t ORDER BY height`,
      );
      const truth = rows as { height: number; n: number; i: number }[];
      const at = (height: number) => truth[height - 1];
      // The last block of a checkpoint whose window starts inside a group.
      const target = truth.find(
        (b) =>
          b.height >= 3000 &&
          at(b.height + 1).n !== b.n &&
          at(b.height - 2304).i > 0,
      );
      if (!target) {
        throw new Error("the seed has no such checkpoint");
      }
      const cut = at(target.height - 2304).n;
      const cutLast = Math.max(
        ...truth.filter((b) => b.n === cut).map((b) => b.height),
      );
      const {
        rows: [{ root }],
      } = await execute(
        sql`SELECT a.root FROM archive a JOIN "l2Block" b ON b.hash = a.block_hash WHERE b.version = ${version} AND b.height = ${target.height}`,
      );
      await sendProposal(target.n, String(root), true);
      const {
        rows: [state],
      } = await execute(sql`
        SELECT
          count(*) FILTER (WHERE b.height <= ${cutLast} AND b.checkpoint_number IS NOT NULL)::int AS "belowOrCut",
          count(*) FILTER (WHERE b.height > ${cutLast} AND b.height < ${labelledFrom}
            AND b.checkpoint_number = t.checkpoint_number
            AND b.index_within_checkpoint = t.index_within_checkpoint)::int AS "placed",
          count(*) FILTER (WHERE b.height >= ${labelledFrom}
            AND b.checkpoint_number = t.checkpoint_number
            AND b.index_within_checkpoint = t.index_within_checkpoint)::int AS "kept"
        FROM "l2Block" b JOIN ${seededPlacement(blocks)} t ON t.height = b.height
        WHERE b.version = ${version}`);
      expect(state).toEqual({
        belowOrCut: 0,
        placed: labelledFrom - 1 - cutLast,
        kept: blocks - labelledFrom + 1,
      });
    });
  });
});
