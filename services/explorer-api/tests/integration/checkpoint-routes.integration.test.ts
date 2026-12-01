import { type EventHandler } from "@chicmoz-pkg/message-bus";
import {
  type ChicmozMessageBusPayload,
  type L2TipsEvent,
} from "@chicmoz-pkg/message-registry";
import { type HexString } from "@chicmoz-pkg/types";
import { deliver, loadFixture } from "@chicmoz/test-harness";
import { type SQL, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  type BuiltBlock,
  buildBlock,
  freshTxHash,
  orderedEvent,
} from "./support/blocks.js";
import { loadChainReads } from "./support/chain.js";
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
type Checkpoint = Message & {
  blocks: Message[];
  proofs: Message[];
  otherProposals: Message[];
};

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
const word = (n: number): HexString => `0x${n.toString(16).padStart(64, "0")}`;

// Each case has checkpoint numbers, slots and heights of its own, far from
// the others' and from the recorded ones; the list case's numbers are the
// highest, so that the newest page is its own.
describe("the checkpoint routes", () => {
  let api: ExplorerApiForTest;
  let blockHandler: EventHandler;
  let proposalHandler: EventHandler;
  let proofHandler: EventHandler;
  let tipsHandler: EventHandler;
  let reads: Awaited<ReturnType<typeof loadChainReads>>;
  let logger: { error: (message: string) => void };
  let execute: (query: SQL) => Promise<unknown>;
  let bumpChainRevision: () => Promise<void>;

  const store = (b: BuiltBlock) => deliver(blockHandler, orderedEvent(b, TIP));
  const propose = (
    checkpointNumber: number,
    archive: string,
    {
      l1Block = 1000,
      isFinalized = true,
      l1ContractAddress = ROLLUP,
    }: {
      l1Block?: number;
      isFinalized?: boolean;
      l1ContractAddress?: string;
    } = {},
  ) =>
    deliver(proposalHandler, {
      ...PROPOSAL_33600,
      l2BlockNumber: undefined,
      checkpointNumber: String(checkpointNumber),
      archive,
      l1BlockNumber: String(l1Block),
      isFinalized,
      l1ContractAddress,
    } as unknown as ChicmozMessageBusPayload);
  const detail = async (checkpointNumber: number | string) => {
    const res = await api.request.get(`/l2/checkpoints/${checkpointNumber}`);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return res.body as Checkpoint;
  };
  const page = async (query: string) => {
    const res = await api.request.get(`/l2/checkpoints?${query}`);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return res.body as Message[];
  };
  /** `count` linked blocks of one checkpoint and slot, indexes from 0. */
  const checkpointBlocks = async (
    from: bigint,
    count: number,
    {
      checkpointNumber,
      slotNumber,
      parent,
    }: { checkpointNumber: number; slotNumber: number; parent?: BuiltBlock },
  ) => {
    const blocks: BuiltBlock[] = [];
    for (let i = 0; i < count; i++) {
      blocks.push(
        await buildBlock(from + BigInt(i), [freshTxHash()], {
          version: VERSION,
          parent: blocks[i - 1] ?? parent,
          slotNumber,
          checkpointNumber,
          indexWithinCheckpoint: i,
        }),
      );
    }
    return blocks;
  };
  const heightsOf = (blocks: Message[]) => blocks.map((b) => b.height);
  const rootOf = (b: BuiltBlock) => b.archive.root.toString();

  // Linked canonical blocks with only the rows the checkpoint reads look up,
  // inserted in bulk: delivering hundreds of blocks would take minutes. `n` is
  // the height; block n's archive root is `bareRoot(n)`.
  const bareHash = (n: SQL) =>
    sql`'0x' || '0c0ffe00' || lpad(to_hex(${n}), 56, '0')`;
  const bareRootSql = (n: SQL) =>
    sql`'0x' || '0c0ffeff' || lpad(to_hex(${n}), 56, '0')`;
  const bareRoot = (n: bigint) =>
    `0x0c0ffeff${n.toString(16).padStart(56, "0")}`;
  const bareBlocks = async ({
    version = VERSION,
    from,
    count,
    checkpointNumber,
    slot,
  }: {
    version?: number;
    from: bigint;
    count: number;
    checkpointNumber: (n: SQL) => SQL;
    slot: (n: SQL) => SQL;
  }) => {
    const n = sql`b."height"`;
    const heights = sql`generate_series(${from}::bigint, ${from + BigInt(count - 1)}::bigint) AS g(n)`;
    const these = sql`b."version" = ${version}::bigint AND b."height" BETWEEN ${from}::bigint AND ${from + BigInt(count - 1)}::bigint AND b."hash" = ${bareHash(n)}`;
    await execute(sql`INSERT INTO "l2Block" ("hash", "height", "version", "checkpoint_number", "index_within_checkpoint")
      SELECT ${bareHash(sql`g.n`)}, g.n, ${version}::bigint, ${checkpointNumber(sql`g.n`)}, (g.n - ${from}::bigint)::int FROM ${heights}`);
    await execute(sql`INSERT INTO "archive" ("root", "next_available_leaf_index", "block_hash")
      SELECT ${bareRootSql(sql`g.n`)}, 0, ${bareHash(sql`g.n`)} FROM ${heights}`);
    await execute(sql`INSERT INTO "header" ("block_hash", "total_fees", "total_mana_used", "sponge_blob_hash")
      SELECT ${bareHash(sql`g.n`)}, 0, 0, '0x00' FROM ${heights}`);
    await execute(sql`INSERT INTO "last_archive" ("root", "next_available_leaf_index", "header_id")
      SELECT ${bareRootSql(sql`${n} - 1`)}, 0, h."id" FROM "header" h JOIN "l2Block" b ON b."hash" = h."block_hash" WHERE ${these}`);
    await execute(sql`INSERT INTO "global_variables" ("header_id", "chain_id", "version", "block_number", "slot_number", "timestamp", "coinbase", "fee_recipient")
      SELECT h."id", 1, ${version}::bigint, ${n}, ${slot(n)}, 0, ${`0x${"00".repeat(20)}`}, ${word(0)}
      FROM "header" h JOIN "l2Block" b ON b."hash" = h."block_hash" WHERE ${these}`);
  };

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
    const { stakingAssetInfoHandler } = await import(
      "../../src/events/received/on-staking-asset-info.js"
    );
    ({ logger } = await import("../../src/logger.js"));
    ({ bumpChainRevision } = await import(
      "../../src/svcs/cache/chain-revision.js"
    ));
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    execute = (query) => getDb().execute(query);
    reads = await loadChainReads();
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

  it("the detail of recorded checkpoint 33600 holds its six blocks, its proposal, its finalized proof and one other proposal", async () => {
    await deliver(proposalHandler, PROPOSAL_33600 as ChicmozMessageBusPayload);
    // The proof ends at 33608, in 33600's epoch (slots 33856 to 33887).
    const end = await buildBlock(47000n, [freshTxHash()], {
      version: VERSION,
      slotNumber: 33885,
      checkpointNumber: 33608,
      indexWithinCheckpoint: 0,
    });
    await store(end);
    await propose(33608, rootOf(end), { l1Block: 12169780 });
    await deliver(proofHandler, PROOF_33608 as ChicmozMessageBusPayload);
    const other = word(0x33600);
    await propose(33600, other, { l1Block: 12169800, isFinalized: false });
    const timestamp = (
      (await api.request.get("/l2/blocks/46972")).body as {
        header: { globalVariables: { timestamp: number } };
      }
    ).header.globalVariables.timestamp;

    expect(await detail(33600)).toEqual({
      checkpointNumber: "33600",
      slot: 33877,
      epoch: 1058,
      status: "unknown",
      firstBlock: "46972",
      lastBlock: "46977",
      blockCount: 6,
      archiveRoot: TESTNET[5].expected.archiveRoot,
      proposedOnL1: {
        l1BlockNumber: "12169706",
        l1BlockHash: PROPOSAL_33600.l1BlockHash,
        l1BlockTimestamp: PROPOSAL_33600.l1BlockTimestamp,
        l1TransactionHash: PROPOSAL_33600.l1TransactionHash,
        l1ContractAddress: ROLLUP,
        isFinalized: true,
      },
      blocks: TESTNET.map(({ expected }) => ({
        height: String(expected.height),
        hash: expected.hash,
        indexWithinCheckpoint: expected.indexWithinCheckpoint,
        txCount: expected.counts.txEffects,
        timestamp,
      })),
      proofs: [
        {
          proverId: PROOF_33608.proverId,
          lastCheckpointNumber: "33608",
          l1BlockNumber: "12169799",
          l1BlockHash: PROOF_33608.l1BlockHash,
          l1BlockTimestamp: PROOF_33608.l1BlockTimestamp,
          l1TransactionHash: PROOF_33608.l1TransactionHash,
          isFinalized: true,
        },
      ],
      otherProposals: [
        {
          archive: other,
          l1BlockNumber: "12169800",
          l1TransactionHash: PROPOSAL_33600.l1TransactionHash,
        },
      ],
    });
  });

  it("the list pages the numbers highest first from `from`, inclusive, and caps the limit at 50", async () => {
    const [one] = await checkpointBlocks(9000n, 1, {
      checkpointNumber: 900001,
      slotNumber: 90001,
    });
    const two = await checkpointBlocks(9010n, 2, {
      checkpointNumber: 900002,
      slotNumber: 90002,
    });
    const [four] = await checkpointBlocks(9020n, 1, {
      checkpointNumber: 900004,
      slotNumber: 90004,
    });
    for (const b of [one, ...two, four]) {
      await store(b);
    }
    await propose(900001, rootOf(one));
    await propose(900002, rootOf(two[1]));
    const numbersOf = async (query: string) =>
      (await page(query)).map((c) => c.checkpointNumber);

    expect(await numbersOf("limit=2")).toEqual(["900004", "900002"]);
    expect(await numbersOf(`from=${INT8_MAX}&limit=1`)).toEqual(["900004"]);
    expect(await numbersOf("from=900003&limit=2")).toEqual([
      "900002",
      "900001",
    ]);
    expect(await numbersOf("from=900002&limit=1")).toEqual(["900002"]);
    const [summary] = await page("from=900002&limit=1");
    const { blocks, proofs, otherProposals, ...ofDetail } =
      await detail(900002);
    expect(summary).toEqual(ofDetail);
    expect(summary).toMatchObject({
      firstBlock: "9010",
      lastBlock: "9011",
      blockCount: 2,
      archiveRoot: rootOf(two[1]),
    });
    expect([blocks.length, proofs, otherProposals]).toEqual([2, [], []]);
    expect((await page("from=900004&limit=1"))[0]).toMatchObject({
      archiveRoot: null,
      proposedOnL1: null,
    });

    for (const [limit, status] of [
      ["1", 200],
      ["50", 200],
      ["0", 400],
      ["51", 400],
    ] as const) {
      const res = await api.request.get(`/l2/checkpoints?limit=${limit}`);
      expect(res.status, `limit ${limit}`).toBe(status);
    }
  });

  it("a number no stored canonical block of the current rollup version carries is 404, up to the highest an int8 holds; a proposal only such a block carries is another proposal", async () => {
    await bareBlocks({
      version: VERSION + 1,
      from: 8999n,
      count: 1,
      checkpointNumber: () => sql`899998`,
      slot: () => sql`89998`,
    });
    await bareBlocks({
      from: 8997n,
      count: 1,
      checkpointNumber: () => sql`899997`,
      slot: () => sql`89997`,
    });
    await propose(899997, bareRoot(8999n), { isFinalized: false });
    await bumpChainRevision();
    for (const number of [
      "899998",
      "899999",
      "0000000000000000001",
      INT8_MAX,
    ]) {
      const res = await api.request.get(`/l2/checkpoints/${number}`);
      expect(res.status, number).toBe(404);
    }
    expect((await detail(899997)).otherProposals).toMatchObject([
      { archive: bareRoot(8999n) },
    ]);
  });

  it("a number that only a proposal or only orphaned blocks carry is 404", async () => {
    await propose(899991, word(0x899991));
    await bareBlocks({
      from: 8990n,
      count: 1,
      checkpointNumber: () => sql`899990`,
      slot: () => sql`89990`,
    });
    await execute(
      sql`UPDATE "l2Block" SET "orphan_timestamp" = ${1_700_000_000_000} WHERE "hash" = ${bareHash(sql`8990`)}`,
    );
    await bumpChainRevision();
    for (const number of ["899991", "899990"]) {
      const res = await api.request.get(`/l2/checkpoints/${number}`);
      expect(res.status, number).toBe(404);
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
      const one = await api.request.get(`/l2/checkpoints/${number}`);
      expect(one.status, number).toBe(400);
      const list = await api.request.get(`/l2/checkpoints?from=${number}`);
      expect(list.status, `from=${number}`).toBe(400);
    }
  });

  it("more than 256 canonical blocks under one number show no L1 data, logged once per read; up to 256 show it", async () => {
    // Linked, one slot; the matched block is the top one.
    await bareBlocks({
      from: 70000n,
      count: 256,
      checkpointNumber: () => sql`700000`,
      slot: () => sql`70000`,
    });
    await propose(700000, bareRoot(70255n));
    await propose(700000, word(0x7000), { l1Block: 900 });
    const trusted = await detail(700000);
    expect(trusted).toMatchObject({
      archiveRoot: bareRoot(70255n),
      proposedOnL1: { l1BlockNumber: "1000" },
      otherProposals: [{ archive: word(0x7000) }],
      firstBlock: "70184",
      lastBlock: "70255",
      blockCount: 72,
    });

    await bareBlocks({
      from: 69999n,
      count: 1,
      checkpointNumber: () => sql`700000`,
      slot: () => sql`70000`,
    });
    await bumpChainRevision();
    const errors = vi.spyOn(logger, "error");
    onTestFinished(() => errors.mockRestore());
    const untrusted = await detail(700000);
    expect(untrusted).toMatchObject({
      archiveRoot: null,
      proposedOnL1: null,
      proofs: [],
      otherProposals: [],
      firstBlock: "70000",
      lastBlock: "70255",
      blockCount: 256,
    });
    expect(untrusted.blocks).toHaveLength(256);
    const logged = () =>
      errors.mock.calls.filter(([message]) =>
        message.startsWith("Checkpoint 700000: more than 256"),
      ).length;
    expect(logged()).toBe(1);
    expect(await page("from=700000&limit=1")).toMatchObject([
      { proposedOnL1: null, blockCount: 256 },
    ]);
    expect(logged()).toBe(2);
  });

  it("while no proposal matches, a checkpoint lists the linked blocks of one slot below its highest block; once one matches, those below the matched block, also when read from the cache", async () => {
    const [otherSlot] = await checkpointBlocks(6000n, 1, {
      checkpointNumber: 600000,
      slotNumber: 60000,
    });
    const blocks = await checkpointBlocks(6001n, 3, {
      checkpointNumber: 600000,
      slotNumber: 60001,
      parent: otherSlot,
    });
    // Stored first at 6002, then replaced there: an orphan inside the run.
    const replaced = await buildBlock(6002n, [freshTxHash()], {
      version: VERSION,
      parent: blocks[0],
      slotNumber: 60001,
      checkpointNumber: 600000,
      indexWithinCheckpoint: 1,
    });
    for (const b of [otherSlot, blocks[0], replaced, blocks[1], blocks[2]]) {
      await store(b);
    }
    expect(await reads.stateOf(replaced.hash)).toEqual({
      hasOrphanedParent: false,
    });
    await propose(600000, rootOf(blocks[1]), {
      l1Block: 900,
      l1ContractAddress: `0x${"ee".repeat(20)}`,
    });
    const summary = async () => (await page("from=600000&limit=1"))[0];
    const unmatched = await detail(600000);
    expect(unmatched).toMatchObject({
      slot: 60001,
      lastBlock: "6003",
      archiveRoot: null,
      proposedOnL1: null,
      proofs: [],
      otherProposals: [],
    });
    expect(heightsOf(unmatched.blocks)).toEqual(["6001", "6002", "6003"]);
    expect(await summary()).toMatchObject({
      lastBlock: "6003",
      proposedOnL1: null,
    });

    // The same key under the current rollup, later on L1: it replaces the row.
    await propose(600000, rootOf(blocks[1]));
    const matched = await detail(600000);
    expect(matched).toMatchObject({
      lastBlock: "6002",
      archiveRoot: rootOf(blocks[1]),
      proposedOnL1: { l1BlockNumber: "1000", l1ContractAddress: ROLLUP },
    });
    expect(heightsOf(matched.blocks)).toEqual(["6001", "6002"]);
    expect(await summary()).toMatchObject({
      lastBlock: "6002",
      proposedOnL1: { l1BlockNumber: "1000" },
    });
  });

  it("other proposals: those of the number that no canonical block carries, under the current rollup, newest first, at most 32; an unlinked block below is not listed", async () => {
    const ofCheckpoint = {
      version: VERSION,
      slotNumber: 50001,
      checkpointNumber: 500000,
    };
    const [first, replaced] = await checkpointBlocks(5001n, 2, ofCheckpoint);
    const matched = await buildBlock(5002n, [freshTxHash()], {
      ...ofCheckpoint,
      parent: first,
      indexWithinCheckpoint: 1,
    });
    const unlinked = await buildBlock(5000n, [freshTxHash()], {
      ...ofCheckpoint,
      indexWithinCheckpoint: 0,
    });
    // A block delivered later below a canonical one, as a replay of an old
    // branch is, leaves the block above it canonical.
    for (const b of [first, replaced, matched, unlinked]) {
      await store(b);
    }
    expect(await reads.stateOf(replaced.hash)).toEqual({
      hasOrphanedParent: false,
    });
    expect(await reads.stateOf(unlinked.hash)).toBe("canonical");
    await propose(500000, rootOf(matched), { l1Block: 200 });
    await propose(500000, rootOf(replaced), { l1Block: 300 });
    await propose(500000, word(0x5000), {
      l1Block: 400,
      l1ContractAddress: `0x${"ee".repeat(20)}`,
    });
    for (let i = 1; i <= 32; i++) {
      await propose(500000, word(0x5000 + i), { l1Block: 100 + i });
    }

    const checkpoint = await detail(500000);
    expect(checkpoint.proposedOnL1).toMatchObject({ l1BlockNumber: "200" });
    expect(heightsOf(checkpoint.blocks)).toEqual(["5001", "5002"]);
    expect(
      checkpoint.otherProposals.map((p) => [p.archive, p.l1BlockNumber]),
    ).toEqual([
      [rootOf(replaced), "300"],
      ...Array.from({ length: 31 }, (_, i) => [
        word(0x5000 + 32 - i),
        String(132 - i),
      ]),
    ]);
  });

  it("proofs: at most 256, earliest L1 block first", async () => {
    // Checkpoints 400000 to 400028 in slots 400000 to 400028, one epoch.
    await bareBlocks({
      from: 4000n,
      count: 29,
      checkpointNumber: (n) => sql`400000 + (${n} - 4000)`,
      slot: (n) => sql`400000 + (${n} - 4000)`,
    });
    const proposalColumns = sql`("l1_contract_address", "l2_block_number", "l1_block_number", "l1_block_hash", "l1_transaction_hash", "l1_block_timestamp", "is_finalized", "archive")`;
    await execute(sql`INSERT INTO "l1_l2_block_proposed" ${proposalColumns}
      SELECT ${ROLLUP}, 400000 + i, 4000 + i, ${word(1)}, ${word(2)}, 0, true, ${bareRootSql(sql`(4000 + i)::bigint`)}
      FROM generate_series(0, 28) AS i`);
    // 29 ends by 9 provers: 261 finalized proofs, at L1 blocks 5001 to 5261.
    await execute(sql`INSERT INTO "l1_l2_proof_verified" ("l1_contract_address", "l2_block_number", "l1_block_number", "l1_block_hash", "l1_transaction_hash", "l1_block_timestamp", "is_finalized", "prover_id")
      SELECT ${ROLLUP}, 400000 + e, 5000 + e * 9 + p, ${word(3)}, ${word(4)}, 0, true, '0x' || lpad(to_hex(p), 40, '0')
      FROM generate_series(0, 28) AS e, generate_series(1, 9) AS p`);
    await bumpChainRevision();

    const { proofs } = await detail(400000);
    expect(proofs).toHaveLength(256);
    expect(proofs.map((p) => p.l1BlockNumber)).toEqual(
      Array.from({ length: 256 }, (_, i) => String(5001 + i)),
    );
  });

  it("status is the last block's native status from the current tips, also for a cached response", async () => {
    const [first, last] = await checkpointBlocks(3000n, 2, {
      checkpointNumber: 300000,
      slotNumber: 30000,
    });
    await store(first);
    await store(last);
    const statuses = async () => [
      (await detail(300000)).status,
      (await page("from=300000&limit=1"))[0]?.status,
    ];
    expect(await statuses()).toEqual(["unknown", "unknown"]);

    const atFirst = {
      block: { number: 3000, hash: first.hash },
      checkpoint: { number: 299999, hash: word(0x3000) },
    };
    await deliver(tipsHandler, {
      tips: {
        proposed: { number: 3001, hash: last.hash },
        checkpointed: atFirst,
        proven: atFirst,
        finalized: atFirst,
      },
      observedAt: Date.now(),
      source: { rpcNodeName: "node", aztecNodeVersion: "test" },
    } satisfies L2TipsEvent);
    expect(await statuses()).toEqual(["proposed", "proposed"]);
  });
});
