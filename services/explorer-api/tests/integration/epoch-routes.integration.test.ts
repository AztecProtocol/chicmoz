import { type EventHandler } from "@chicmoz-pkg/message-bus";
import {
  type ChicmozMessageBusPayload,
  type L2TipsEvent,
} from "@chicmoz-pkg/message-registry";
import { deliver, loadFixture } from "@chicmoz/test-harness";
import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type DbReader } from "../../src/svcs/database/controllers/l2-checkpoint/matched-block.js";
import {
  type BuiltBlock,
  buildBlock,
  freshTxHash,
  orderedEvent,
  withPlacement,
} from "./support/blocks.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";
import {
  producerFrameData,
  recordedBlocks,
} from "./support/recorded-blocks.js";

type Message = Record<string, unknown>;
type Epoch = Message & { checkpoints: Message[]; proofs: Message[] };

const TESTNET = recordedBlocks("testnet");
const VERSION = loadFixture("testnet", "node-info", "node-info").data.result
  .rollupVersion;
const PROPOSAL_33600 = producerFrameData(
  "checkpoint-proposed-33600",
  "L1_L2_BLOCK_PROPOSED_EVENT",
  "ethereum-listener",
) as Message;
const PROOF_33608 = producerFrameData(
  "proof-verified-33608",
  "L1_L2_PROOF_VERIFIED_EVENT",
  "ethereum-listener",
) as Message;
const ROLLUP = PROPOSAL_33600.l1ContractAddress as string;
const EPOCH_DURATION = 32;
// Ordered deliveries demote canonical blocks above their tip; none here.
const TIP = 10_000_000;
const INT8_MAX = "9223372036854775807";
const prover = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const first = (epoch: number) => epoch * EPOCH_DURATION;

// Recorded checkpoint 33600 is in slot 33877 of epoch 1058 (slots 33856 to
// 33887). Every other case has epochs, heights and checkpoint numbers of its
// own, slots rising with heights; the list case's are the highest, so that
// the newest page is its own. Checkpoints are stored apart in height: an
// ordered block demotes an unlinked canonical block below it.
describe("the epoch routes", () => {
  let api: ExplorerApiForTest;
  let blockHandler: EventHandler;
  let proposalHandler: EventHandler;
  let proofHandler: EventHandler;
  let tipsHandler: EventHandler;
  let stakingAssetInfoHandler: EventHandler;
  let execute: (query: SQL) => Promise<unknown>;
  let bumpChainRevision: () => Promise<void>;

  const store = (b: BuiltBlock) => deliver(blockHandler, orderedEvent(b, TIP));
  const propose = (checkpointNumber: number, archive: string, l1Block = 1000) =>
    deliver(proposalHandler, {
      ...PROPOSAL_33600,
      l2BlockNumber: undefined,
      checkpointNumber: String(checkpointNumber),
      archive,
      l1BlockNumber: String(l1Block),
      isFinalized: true,
    } as unknown as ChicmozMessageBusPayload);
  const prove = (
    end: number,
    proverId: string,
    l1Block: number,
    isFinalized = true,
  ) =>
    deliver(proofHandler, {
      ...PROOF_33608,
      l2BlockNumber: undefined,
      checkpointNumber: String(end),
      proverId,
      l1BlockNumber: String(l1Block),
      isFinalized,
    } as unknown as ChicmozMessageBusPayload);
  /** A stored checkpoint of `count` linked blocks of one slot, proposed with its last block's archive root when `l1Block` is given. */
  const checkpoint = async ({
    height,
    count = 1,
    checkpointNumber,
    slotNumber,
    l1Block,
  }: {
    height: bigint;
    count?: number;
    checkpointNumber: number;
    slotNumber: number;
    l1Block?: number;
  }) => {
    const blocks: BuiltBlock[] = [];
    for (let i = 0; i < count; i++) {
      const block = await buildBlock(height + BigInt(i), [freshTxHash()], {
        version: VERSION,
        parent: blocks[i - 1],
        slotNumber,
        checkpointNumber,
        indexWithinCheckpoint: i,
      });
      await store(block);
      blocks.push(block);
    }
    if (l1Block !== undefined) {
      await propose(
        checkpointNumber,
        blocks[count - 1].archive.root.toString(),
        l1Block,
      );
    }
    return blocks;
  };
  const get = async (path: string) => {
    const res = await api.request.get(path);
    expect(res.status, `${path}: ${res.text.slice(0, 300)}`).toBe(200);
    return res.body as unknown;
  };
  const detail = async (epochNumber: number | string) =>
    (await get(`/l2/epochs/${epochNumber}`)) as Epoch;
  const page = async (query: string) =>
    (await get(`/l2/epochs?${query}`)) as Message[];
  const statusOf = async (path: string) => (await api.request.get(path)).status;
  /** For `n` as a checkpoint and as an epoch: whether a number search lists it, and its page's status. */
  const foundAs = async (n: number | string) => {
    const { results } = (await get(`/l2/search?q=${n}`)) as {
      results: Record<string, unknown[]>;
    };
    return {
      checkpoint: [
        results.checkpoints.length > 0,
        await statusOf(`/l2/checkpoints/${n}`),
      ],
      epoch: [results.epochs.length > 0, await statusOf(`/l2/epochs/${n}`)],
    };
  };
  /** The checkpoint detail without the fields a summary leaves out. */
  const checkpointSummary = async (checkpointNumber: number) =>
    Object.fromEntries(
      Object.entries(
        (await get(`/l2/checkpoints/${checkpointNumber}`)) as Message,
      ).filter(
        ([key]) => !["blocks", "proofs", "otherProposals"].includes(key),
      ),
    );
  const timestampOf = async (height: number) =>
    (
      (await get(`/l2/blocks/${height}`)) as {
        header: { globalVariables: { timestamp: number } };
      }
    ).header.globalVariables.timestamp;
  const proofsOf = (epoch: Epoch) =>
    epoch.proofs.map((p) => [p.proverId, p.lastCheckpointNumber]);

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    ({ blockHandler } = await import(
      "../../src/events/received/on-block/index.js"
    ));
    ({
      l1L2BlockProposedHandler: proposalHandler,
      l1L2ProofVerifiedHandler: proofHandler,
    } = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    ));
    ({ l2TipsHandler: tipsHandler } = await import(
      "../../src/events/received/on-l2-tips.js"
    ));
    ({ stakingAssetInfoHandler } = await import(
      "../../src/events/received/on-staking-asset-info.js"
    ));
    ({ bumpChainRevision } = await import(
      "../../src/svcs/cache/chain-revision.js"
    ));
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    execute = (query) => getDb().execute(query);
    for (const { event } of TESTNET) {
      await deliver(blockHandler, event);
    }
    await deliver(stakingAssetInfoHandler, {
      chainInfo: {
        ...chainInfoEvent.chainInfo,
        rollupVersion: BigInt(VERSION),
        l1ContractAddresses: {
          ...chainInfoEvent.chainInfo.l1ContractAddresses,
          rollupAddress: ROLLUP,
        },
        epochDuration: EPOCH_DURATION,
      },
    });
  });

  afterAll(async () => {
    await api?.close();
  });

  it("the epoch of recorded checkpoint 33600 holds its checkpoints as the checkpoint routes give them, their counts and the finalized proof", async () => {
    await deliver(proposalHandler, PROPOSAL_33600 as ChicmozMessageBusPayload);
    // The recorded proof ends at 33608, in the same epoch.
    await checkpoint({
      height: 47000n,
      checkpointNumber: 33608,
      slotNumber: 33885,
      l1Block: 12169780,
    });
    await deliver(proofHandler, PROOF_33608 as ChicmozMessageBusPayload);

    const epoch = await detail(1058);
    expect(epoch).toEqual({
      epochNumber: 1058,
      epochDuration: 32,
      firstSlot: 33856,
      lastSlot: 33887,
      ended: false,
      status: "unknown",
      firstCheckpoint: "33600",
      lastCheckpoint: "33608",
      checkpointCount: 2,
      firstBlock: "46972",
      lastBlock: "47000",
      blockCount: 7,
      txCount:
        TESTNET.reduce(
          (sum, { expected }) => sum + expected.counts.txEffects,
          0,
        ) + 1,
      firstBlockTimestamp: await timestampOf(46972),
      lastBlockTimestamp: await timestampOf(47000),
      proofs: ((await get("/l2/checkpoints/33600")) as Epoch).proofs,
      checkpoints: [
        await checkpointSummary(33600),
        await checkpointSummary(33608),
      ],
    });
    expect(proofsOf(epoch)).toEqual([[PROOF_33608.proverId, "33608"]]);
  });

  it("a proof of the next epoch is listed there, not in the epoch below, which has ended", async () => {
    expect((await detail(1058)).ended).toBe(false);
    // Read before the proposal and the proof, whose writes also invalidate.
    const [next] = await checkpoint({
      height: 47010n,
      checkpointNumber: 33620,
      slotNumber: 33890,
    });
    expect((await detail(1058)).ended).toBe(true);
    await propose(33620, next.archive.root.toString(), 12169850);
    await prove(33620, prover(0xe1), 12169900);

    expect(proofsOf(await detail(1059))).toEqual([[prover(0xe1), "33620"]]);
    expect(proofsOf(await detail(1058))).toEqual([
      [PROOF_33608.proverId, "33608"],
    ]);
  });

  it("the finalized proofs of two provers in one epoch are both listed, earliest L1 block first, from its lowest proposed checkpoint", async () => {
    // Below the proposed ones, a checkpoint with no L1 proposal.
    await checkpoint({
      height: 59990n,
      checkpointNumber: 1999999,
      slotNumber: first(20000),
    });
    await checkpoint({
      height: 60000n,
      checkpointNumber: 2000000,
      slotNumber: first(20000) + 1,
      l1Block: 2000,
    });
    await checkpoint({
      height: 60010n,
      count: 2,
      checkpointNumber: 2000001,
      slotNumber: first(20000) + 5,
      l1Block: 2001,
    });
    await prove(2000000, prover(0xa1), 3100);
    await prove(2000001, prover(0xa2), 3000);

    const epoch = await detail(20000);
    expect(proofsOf(epoch)).toEqual([
      [prover(0xa2), "2000001"],
      [prover(0xa1), "2000000"],
    ]);
    expect(epoch).toMatchObject({
      firstCheckpoint: "1999999",
      checkpointCount: 3,
      blockCount: 4,
    });
  });

  it("an epoch with blocks and no finalized proof lists none", async () => {
    await checkpoint({
      height: 65000n,
      checkpointNumber: 2500000,
      slotNumber: first(25000) + 3,
      l1Block: 2500,
    });
    await prove(2500000, prover(0xb1), 2600, false);

    expect(await detail(25000)).toMatchObject({
      firstCheckpoint: "2500000",
      blockCount: 1,
      proofs: [],
    });
  });

  it("an epoch whose slots hold no canonical block carrying a checkpoint number is 404, up to the highest number an int8 holds", async () => {
    // A block without checkpoint fields, and an orphaned labelled one.
    const [unlabelled] = await checkpoint({
      height: 80000n,
      checkpointNumber: 4000000,
      slotNumber: first(40000),
    });
    const [orphaned] = await checkpoint({
      height: 80100n,
      checkpointNumber: 4000100,
      slotNumber: first(40001),
    });
    await execute(
      sql`UPDATE "l2Block" SET "checkpoint_number" = NULL, "index_within_checkpoint" = NULL WHERE "hash" = ${unlabelled.hash}`,
    );
    await execute(
      sql`UPDATE "l2Block" SET "orphan_timestamp" = ${1_700_000_000_000} WHERE "hash" = ${orphaned.hash}`,
    );
    await bumpChainRevision();

    for (const epochNumber of [
      "40000",
      "40001",
      "39999",
      "0000000000000000001",
      INT8_MAX,
    ]) {
      expect(await statusOf(`/l2/epochs/${epochNumber}`), epochNumber).toBe(
        404,
      );
    }
  });

  it("a malformed number is 400, as the detail's number and as the list's `from`", async () => {
    for (const number of [
      "abc",
      "-1",
      "1.5",
      "0x10",
      "9223372036854775808",
      "00000000000000000001",
    ]) {
      expect(await statusOf(`/l2/epochs/${number}`), number).toBe(400);
      expect(await statusOf(`/l2/epochs?from=${number}`), number).toBe(400);
    }
  });

  it("status is the last block's native status from the current tips, for the epoch and its checkpoints, also for a cached response", async () => {
    const [low, high] = await checkpoint({
      height: 70000n,
      count: 2,
      checkpointNumber: 3000000,
      slotNumber: first(30000),
    });
    const statuses = async () => {
      const epoch = await detail(30000);
      return [epoch.status, epoch.checkpoints[0]?.status];
    };
    expect(await statuses()).toEqual(["unknown", "unknown"]);

    const atLow: L2TipsEvent["tips"]["checkpointed"] = {
      block: { number: 70000, hash: low.hash },
      checkpoint: { number: 2999999, hash: `0x${"30".repeat(32)}` },
    };
    await deliver(tipsHandler, {
      tips: {
        proposed: { number: 70001, hash: high.hash },
        checkpointed: atLow,
        proven: atLow,
        finalized: atLow,
      },
      observedAt: Date.now(),
      source: { rpcNodeName: "node", aztecNodeVersion: "test" },
    } satisfies L2TipsEvent);
    expect(await statuses()).toEqual(["proposed", "proposed"]);
  });

  it("a page goes on below an epoch whose only label is of a checkpoint headed in the epoch below, to its limit", async () => {
    await checkpoint({
      height: 85000n,
      checkpointNumber: 4599800,
      slotNumber: first(45998) + 4,
    });
    await checkpoint({
      height: 85010n,
      checkpointNumber: 4599900,
      slotNumber: first(45999) + 2,
      l1Block: 4600,
    });
    // The L1 proposal matches the block above, so the checkpoint's head is
    // there, in epoch 45999.
    await checkpoint({
      height: 85020n,
      checkpointNumber: 4599900,
      slotNumber: first(46000) + 1,
    });
    const numbersOf = async (query: string) =>
      (await page(query)).map((e) => e.epochNumber);

    expect(await foundAs(46000)).toEqual({
      checkpoint: [false, 404],
      epoch: [false, 404],
    });
    expect((await foundAs(45999)).epoch).toEqual([true, 200]);
    expect(await numbersOf("from=46000&limit=1")).toEqual([45999]);
    expect(await numbersOf("from=46000&limit=2")).toEqual([45999, 45998]);
  });

  it("an epoch lists its 32 checkpoints beside a lower number whose checkpoint is headed in another epoch", async () => {
    await checkpoint({
      height: 86000n,
      checkpointNumber: 4700000,
      slotNumber: first(47000) + 5,
      l1Block: 4700,
    });
    await checkpoint({
      height: 86010n,
      checkpointNumber: 4700000,
      slotNumber: first(47001),
    });
    for (let i = 0; i < 32; i++) {
      await checkpoint({
        height: 86020n + BigInt(2 * i),
        checkpointNumber: 4700001 + i,
        slotNumber: first(47001) + i,
      });
    }

    expect(await detail(47001)).toMatchObject({
      firstCheckpoint: "4700001",
      lastCheckpoint: "4700032",
      checkpointCount: 32,
    });
  });

  it("epoch 0 is served, and a page down onto it stops there", async () => {
    await checkpoint({
      height: 100n,
      checkpointNumber: 10,
      slotNumber: first(0) + 3,
    });
    await checkpoint({
      height: 110n,
      checkpointNumber: 11,
      slotNumber: first(1),
    });

    expect(await detail(0)).toMatchObject({
      epochNumber: 0,
      firstSlot: 0,
      lastSlot: 31,
      firstCheckpoint: "10",
      checkpointCount: 1,
    });
    expect((await page("from=1&limit=3")).map((e) => e.epochNumber)).toEqual([
      1, 0,
    ]);
    expect((await page("from=0")).map((e) => e.epochNumber)).toEqual([0]);
  });

  it("a number search lists the checkpoint and the epoch of the number while their pages are found, and nothing for a number past int8", async () => {
    await checkpoint({
      height: 48000n,
      checkpointNumber: 1100,
      slotNumber: first(1100) + 2,
    });
    const [orphaned] = await checkpoint({
      height: 48010n,
      checkpointNumber: 1101,
      slotNumber: first(1101),
    });
    await execute(
      sql`UPDATE "l2Block" SET "orphan_timestamp" = ${1_700_000_000_000} WHERE "hash" = ${orphaned.hash}`,
    );

    expect(await foundAs(1100)).toEqual({
      checkpoint: [true, 200],
      epoch: [true, 200],
    });
    expect(await foundAs(1101)).toEqual({
      checkpoint: [false, 404],
      epoch: [false, 404],
    });
    const search = async (q: string) =>
      ((await get(`/l2/search?q=${q}`)) as { results: Record<string, unknown> })
        .results;
    expect(await search("1100")).toMatchObject({
      checkpoints: [{ checkpointNumber: "1100" }],
      epochs: [{ epochNumber: 1100 }],
    });
    expect(Object.values(await search("9223372036854775808")).flat()).toEqual(
      [],
    );
  });

  it("an epoch read sets the statement timeout to its time left before each of its statements, down to 1 ms past its deadline, and only in its transaction", async () => {
    const { getEpoch, startEpochRead } = await import(
      "../../src/svcs/database/controllers/l2-epoch/get.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const db = getDb();
    const dialect = new PgDialect();
    // Through `dbTx`, each completed statement: "start", "read", or the
    // statement timeout a refresh set.
    const recorded = (dbTx: DbReader, statements: string[]): DbReader => ({
      execute: async <TRow extends Record<string, unknown>>(
        query: SQLWrapper,
      ) => {
        const result = await dbTx.execute<TRow>(query);
        const text = dialect.sqlToQuery(query.getSQL()).sql;
        statements.push(
          text === "SELECT set_config('statement_timeout', $1, true)"
            ? String(result.rows[0]?.set_config)
            : text.startsWith("SELECT set_config('statement_timeout'")
              ? "start"
              : "read",
        );
        return result;
      },
    });

    const statements: string[] = [];
    const transaction = db.transaction.bind(db);
    const spy = vi
      .spyOn(db, "transaction")
      .mockImplementation(((
        fn: (tx: DbReader) => Promise<unknown>,
        config?: Parameters<typeof transaction>[1],
      ) =>
        transaction(
          (tx) => fn(recorded(tx, statements)),
          config,
        )) as typeof db.transaction);
    try {
      expect(await getEpoch(1058n)).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
    // The frame, then the heads, members and proofs of the epoch, each after
    // a refresh.
    expect(
      statements.map((s) => (s === "start" || s === "read" ? s : "refresh")),
    ).toEqual([
      "start",
      ...Array.from({ length: 4 }, () => ["refresh", "read"]).flat(),
    ]);

    const timeouts: string[] = [];
    const failure = await db
      .transaction(async (tx) => {
        const dbTx = await startEpochRead(recorded(tx, timeouts), 300);
        await dbTx.execute(sql`SELECT 1`);
        await new Promise((resolve) => setTimeout(resolve, 350));
        await dbTx.execute(sql`SELECT pg_sleep(1)`);
      })
      .catch((error: unknown) => error);

    const [before, after] = timeouts.filter((s) => s.endsWith("ms"));
    expect(Number.parseInt(before)).toBeGreaterThanOrEqual(1);
    expect(Number.parseInt(before)).toBeLessThanOrEqual(300);
    expect(after).toBe("1ms");
    expect(failure).toMatchObject({ code: "57014" });
    expect(await execute(sql`SHOW statement_timeout`)).toMatchObject({
      rows: [{ statement_timeout: "0" }],
    });
  });

  it("the first finalized proof to reach an ended epoch's last checkpoint gives its L1 time, also behind 256 earlier listed proofs", async () => {
    await checkpoint({
      height: 87000n,
      checkpointNumber: 4850000,
      slotNumber: first(48500) + 1,
      l1Block: 4850,
    });
    await checkpoint({
      height: 87010n,
      checkpointNumber: 4850001,
      slotNumber: first(48500) + 2,
      l1Block: 4851,
    });
    // 256 proofs ending at the first checkpoint, at L1 blocks 9001 to 9256,
    // then two ending at the last, at 9300 and 9400; each at its block × 1000 ms.
    const insertProofs = (end: number, l1Blocks: SQL, prover: SQL) =>
      execute(sql`INSERT INTO "l1_l2_proof_verified" ("l1_contract_address", "l2_block_number", "l1_block_number", "l1_block_hash", "l1_transaction_hash", "l1_block_timestamp", "is_finalized", "prover_id")
        SELECT ${ROLLUP}, ${end}, b, ${`0x${"59".repeat(32)}`}, ${`0x${"87".repeat(32)}`}, b * 1000, true, ${prover}
        FROM ${l1Blocks}`);
    await insertProofs(
      4850000,
      sql`generate_series(9001, 9256) AS g(b)`,
      sql`'0x' || lpad(to_hex(b), 40, '0')`,
    );
    await insertProofs(
      4850001,
      sql`(VALUES (9400), (9300)) AS g(b)`,
      sql`'0x' || lpad(to_hex(b), 40, '0')`,
    );
    await bumpChainRevision();
    const fullProofOf = async () => {
      const epoch = await detail(48500);
      const [summary] = await page("from=48500&limit=1");
      return {
        ended: epoch.ended,
        listed: epoch.proofs.length,
        lastListedEnd: epoch.proofs[255]?.lastCheckpointNumber,
        detail: epoch.fullProofTimestamp,
        list: summary?.fullProofTimestamp,
      };
    };

    expect(await fullProofOf()).toEqual({
      ended: false,
      listed: 256,
      lastListedEnd: "4850000",
      detail: undefined,
      list: undefined,
    });
    // The next checkpoint, proposed on L1 in the next epoch: 4850001 was
    // this epoch's last.
    await checkpoint({
      height: 87020n,
      checkpointNumber: 4850002,
      slotNumber: first(48501),
      l1Block: 4852,
    });
    expect(await fullProofOf()).toEqual({
      ended: true,
      listed: 256,
      lastListedEnd: "4850000",
      detail: 9_300_000,
      list: 9_300_000,
    });
  });

  it("an ended epoch gives no full proof's time while the checkpoint after its last listed one is not stored in a later epoch", async () => {
    await checkpoint({
      height: 87100n,
      checkpointNumber: 4860000,
      slotNumber: first(48600) + 1,
      l1Block: 4860,
    });
    await checkpoint({
      height: 87110n,
      checkpointNumber: 4860001,
      slotNumber: first(48600) + 2,
      l1Block: 4861,
    });
    // Checkpoint 4860002, the epoch's last, is not stored; the next epoch's
    // first is. So the proof below may end short of the epoch.
    await checkpoint({
      height: 87130n,
      checkpointNumber: 4860003,
      slotNumber: first(48601),
    });
    await prove(4860001, prover(0xb1), 4900);

    const epoch = await detail(48600);
    const [summary] = await page("from=48600&limit=1");
    expect({
      ended: epoch.ended,
      proofs: proofsOf(epoch),
      detail: epoch.fullProofTimestamp,
      list: summary?.fullProofTimestamp,
    }).toEqual({
      ended: true,
      proofs: [[prover(0xb1), "4860001"]],
      detail: undefined,
      list: undefined,
    });
  });

  it("an ended epoch gives no full proof's time while the next number is carried in a later epoch only by a block no L1 proposal of it matches", async () => {
    await checkpoint({
      height: 87200n,
      checkpointNumber: 4870000,
      slotNumber: first(48700) + 30,
      l1Block: 4870,
    });
    // The real 4870001, in the epoch's last slot and proposed on L1, is
    // stored without its number; a block of the next epoch carries it.
    const real = await buildBlock(87210n, [freshTxHash()], {
      version: VERSION,
      slotNumber: first(48700) + 31,
    });
    await store(withPlacement(real, 4870001, 2 ** 31));
    await propose(4870001, real.archive.root.toString(), 4871);
    await checkpoint({
      height: 87220n,
      checkpointNumber: 4870001,
      slotNumber: first(48701),
    });
    await prove(4870000, prover(0xc1), 4950);

    const epoch = await detail(48700);
    const [summary] = await page("from=48700&limit=1");
    expect({
      ended: epoch.ended,
      lastCheckpoint: epoch.lastCheckpoint,
      proofs: proofsOf(epoch),
      detail: epoch.fullProofTimestamp,
      list: summary?.fullProofTimestamp,
    }).toEqual({
      ended: true,
      lastCheckpoint: "4870000",
      proofs: [[prover(0xc1), "4870000"]],
      detail: undefined,
      list: undefined,
    });
  });

  it("once the rollup's slot timing is stored for the version read, an epoch and the list give when it closes, also after cached reads", async () => {
    const storeTiming = (timing: Message) =>
      deliver(stakingAssetInfoHandler, {
        chainInfo: {
          ...chainInfoEvent.chainInfo,
          rollupVersion: BigInt(VERSION),
          l1ContractAddresses: {
            ...chainInfoEvent.chainInfo.l1ContractAddresses,
            rollupAddress: ROLLUP,
          },
          epochDuration: EPOCH_DURATION,
          ...timing,
        },
      });
    const changeStored = async (set: SQL) => {
      await execute(sql`UPDATE "l2_chain_info" SET ${set}`);
      await bumpChainRevision();
    };
    const closeOf = async () => {
      const { slotDuration, endTimestamp } = await detail(1058);
      const [summary] = await page("from=1058&limit=1");
      return [
        [slotDuration, endTimestamp],
        [summary?.slotDuration, summary?.endTimestamp],
      ];
    };
    const ABSENT = [
      [undefined, undefined],
      [undefined, undefined],
    ];

    expect(await closeOf()).toEqual(ABSENT);
    await storeTiming({ slotDuration: 36, genesisTime: 1_700_000_000 });
    // (1_700_000_000 + (1058 + 1) × 32 × 36) × 1000
    const CLOSE = [36, 1_701_219_968_000];
    expect(await closeOf()).toEqual([CLOSE, CLOSE]);

    // A new version's block can arrive before its chain info.
    await changeStored(sql`"rollup_version" = "rollup_version" + 1`);
    expect(await closeOf()).toEqual(ABSENT);
    await changeStored(sql`"rollup_version" = "rollup_version" - 1`);
    expect(await closeOf()).toEqual([CLOSE, CLOSE]);

    // A writer that knows nothing of the timing moves the row to another
    // rollup at the same version, as an older API version would.
    const moveTo = (address: string) =>
      changeStored(
        sql`"l1_contract_addresses" = jsonb_set("l1_contract_addresses", '{rollupAddress}', to_jsonb(${address}::text))`,
      );
    await moveTo(`0x${"0e".repeat(20)}`);
    expect(await closeOf()).toEqual(ABSENT);
    await moveTo(ROLLUP);
    expect(await closeOf()).toEqual([CLOSE, CLOSE]);

    await changeStored(sql`"genesis_time" = NULL`);
    expect(await closeOf()).toEqual(ABSENT);
    // Past what a date holds.
    await storeTiming({ slotDuration: 36, genesisTime: Number.MAX_SAFE_INTEGER });
    expect(await closeOf()).toEqual(ABSENT);
  });

  it("the list pages the epochs highest first from `from`, inclusive, each the detail without its checkpoints, and caps the limit at 12", async () => {
    await checkpoint({
      height: 90000n,
      checkpointNumber: 5000000,
      slotNumber: first(50000) + 31,
    });
    await checkpoint({
      height: 90010n,
      checkpointNumber: 5000100,
      slotNumber: first(50001),
    });
    // Epoch 50002 holds only an orphaned block.
    const [orphaned] = await checkpoint({
      height: 90015n,
      checkpointNumber: 5000200,
      slotNumber: first(50002),
    });
    await checkpoint({
      height: 90020n,
      checkpointNumber: 5000300,
      slotNumber: first(50003) + 1,
    });
    await execute(
      sql`UPDATE "l2Block" SET "orphan_timestamp" = ${1_700_000_000_000} WHERE "hash" = ${orphaned.hash}`,
    );
    await bumpChainRevision();
    const numbersOf = async (query: string) =>
      (await page(query)).map((e) => e.epochNumber);

    expect(await numbersOf("limit=2")).toEqual([50003, 50001]);
    expect(await numbersOf(`from=${INT8_MAX}&limit=1`)).toEqual([50003]);
    expect(await numbersOf("from=50002&limit=2")).toEqual([50001, 50000]);
    const [summary] = await page("from=50000&limit=1");
    const { checkpoints, ...ofDetail } = await detail(50000);
    expect(summary).toEqual(ofDetail);
    expect(checkpoints).toHaveLength(1);

    for (const [limit, status] of [
      ["12", 200],
      ["0", 400],
      ["13", 400],
    ] as const) {
      expect(await statusOf(`/l2/epochs?limit=${limit}`), limit).toBe(status);
    }
  });

  it("once a new rollup is stored without its epoch length, an epoch is 404 and the list is empty, also after cached reads", async () => {
    expect((await detail(1058)).epochNumber).toBe(1058);
    expect((await page("")).length).toBeGreaterThan(0);

    // A rollup address change clears the stored epoch length.
    await deliver(stakingAssetInfoHandler, {
      chainInfo: {
        ...chainInfoEvent.chainInfo,
        rollupVersion: BigInt(VERSION),
        l1ContractAddresses: {
          ...chainInfoEvent.chainInfo.l1ContractAddresses,
          rollupAddress: `0x${"0e".repeat(20)}`,
        },
      },
    });

    expect(await statusOf("/l2/epochs/1058")).toBe(404);
    expect(await page("")).toEqual([]);
  });
});
