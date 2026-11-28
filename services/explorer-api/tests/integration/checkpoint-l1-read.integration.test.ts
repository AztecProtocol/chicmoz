import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { type HexString } from "@chicmoz-pkg/types";
import { deliver, loadFixture } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
type Shown = { archive: string; l1BlockNumber: string } | undefined;

const TESTNET = recordedBlocks("testnet");
const VERSION = loadFixture("testnet", "node-info", "node-info").data.result
  .rollupVersion;
const PROPOSAL_33600 = producerFrameData(
  "checkpoint-proposed-33600",
  "L1_L2_BLOCK_PROPOSED_EVENT",
  "ethereum-listener",
) as Message;
const ROLLUP = PROPOSAL_33600.l1ContractAddress as string;
// Ordered deliveries demote canonical blocks above their tip; none here.
const TIP = 10_000_000;

// A block shows the proposal whose archive root a canonical block of its
// checkpoint carries, at or above it, in its slot and linked to it. The
// synthetic cases sit far below the recorded heights and far apart, each
// with numbers of its own, so no case's candidates reach another's.
describe("a block shows its checkpoint's L1 proposal", () => {
  let api: ExplorerApiForTest;
  let blockHandler: EventHandler;
  let proposalHandler: EventHandler;
  let reads: Awaited<ReturnType<typeof loadChainReads>>;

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
  const shownAt = async (heightOrHash: bigint | HexString): Promise<Shown> => {
    const res = await api.request.get(`/l2/blocks/${heightOrHash}`);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    const { proposedOnL1 } = res.body as { proposedOnL1?: Message };
    return proposedOnL1
      ? {
          archive: proposedOnL1.archive as string,
          l1BlockNumber: proposedOnL1.l1BlockNumber as string,
        }
      : undefined;
  };
  const shown = (blocks: BuiltBlock[]) =>
    Promise.all(blocks.map((b) => shownAt(b.height)));
  const proposalOf = (b: BuiltBlock, l1Block = 1000): Shown => ({
    archive: b.archive.root.toString(),
    l1BlockNumber: String(l1Block),
  });
  /** `count` linked blocks of one checkpoint and slot, indexes from 0. */
  const checkpointBlocks = async (
    from: bigint,
    count: number,
    {
      checkpointNumber,
      slotNumber,
    }: { checkpointNumber: number; slotNumber: number },
  ) => {
    const blocks: BuiltBlock[] = [];
    for (let i = 0; i < count; i++) {
      blocks.push(
        await buildBlock(from + BigInt(i), [freshTxHash()], {
          version: VERSION,
          parent: blocks[i - 1],
          slotNumber,
          checkpointNumber,
          indexWithinCheckpoint: i,
        }),
      );
    }
    return blocks;
  };

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    ({ blockHandler } = await import(
      "../../src/events/received/on-block/index.js"
    ));
    ({ l1L2BlockProposedHandler: proposalHandler } = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    ));
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    reads = await loadChainReads();
    for (const { event } of TESTNET) {
      await deliver(blockHandler, event);
    }
    await deliver(chainInfoHandler, {
      chainInfo: {
        ...chainInfoEvent.chainInfo,
        rollupVersion: BigInt(VERSION),
        l1ContractAddresses: {
          ...chainInfoEvent.chainInfo.l1ContractAddresses,
          rollupAddress: ROLLUP,
        },
      },
    });
  });

  afterAll(async () => {
    await api?.close();
  });

  it("the six recorded blocks of checkpoint 33600 show its proposal, one by one and as a page", async () => {
    await deliver(proposalHandler, PROPOSAL_33600 as ChicmozMessageBusPayload);
    const heights = TESTNET.map((b) => b.expected.height);
    expect(heights).toEqual([46972, 46973, 46974, 46975, 46976, 46977]);
    const expected = {
      l1ContractAddress: PROPOSAL_33600.l1ContractAddress,
      l1BlockNumber: "12169706",
      l1BlockHash: PROPOSAL_33600.l1BlockHash,
      l1TransactionHash: PROPOSAL_33600.l1TransactionHash,
      l1BlockTimestamp: PROPOSAL_33600.l1BlockTimestamp,
      isFinalized: true,
      archive: TESTNET[5].expected.archiveRoot,
    };

    for (const height of heights) {
      const res = await api.request.get(`/l2/blocks/${height}`);
      expect(res.status).toBe(200);
      expect((res.body as Message).proposedOnL1, `block ${height}`).toEqual(
        expected,
      );
    }
    const page = await api.request.get(
      `/l2/blocks?from=${heights[0]}&to=${heights[5] + 1}`,
    );
    expect(page.status).toBe(200);
    expect(
      (page.body as Message[]).map((b) => [b.height, b.proposedOnL1]),
    ).toEqual(heights.map((h) => [String(h), expected]).reverse());
  });

  it("a block read before its proposal arrives shows the proposal on the next read", async () => {
    const blocks = await checkpointBlocks(1000n, 2, {
      checkpointNumber: 101,
      slotNumber: 2001,
    });
    for (const b of blocks) {
      await store(b);
    }
    expect(await shownAt(blocks[0].height)).toBeUndefined();
    await propose(101, blocks[1].archive.root.toString());
    expect(await shownAt(blocks[0].height)).toEqual(proposalOf(blocks[1]));
  });

  it("a checkpoint whose proposed last block is not stored shows nothing; a block above the matched block shows nothing while those below show the proposal", async () => {
    const unstoredLast = await checkpointBlocks(1100n, 3, {
      checkpointNumber: 111,
      slotNumber: 2101,
    });
    await store(unstoredLast[0]);
    await store(unstoredLast[1]);
    await propose(111, unstoredLast[2].archive.root.toString());
    const aboveMatched = await checkpointBlocks(1200n, 4, {
      checkpointNumber: 121,
      slotNumber: 2201,
    });
    for (const b of aboveMatched) {
      await store(b);
    }
    await propose(121, aboveMatched[2].archive.root.toString());

    expect(await shown(unstoredLast.slice(0, 2))).toEqual([
      undefined,
      undefined,
    ]);
    const matched = proposalOf(aboveMatched[2]);
    expect(await shown(aboveMatched)).toEqual([
      matched,
      matched,
      matched,
      undefined,
    ]);
  });

  it("of two proposals of one number, the one a canonical block carries is shown", async () => {
    const [first, replaced] = await checkpointBlocks(1300n, 2, {
      checkpointNumber: 131,
      slotNumber: 2301,
    });
    await store(first);
    await store(replaced);
    const canonical = await buildBlock(1301n, [freshTxHash()], {
      version: VERSION,
      parent: first,
      slotNumber: 2301,
      checkpointNumber: 131,
      indexWithinCheckpoint: 1,
    });
    await store(canonical);
    expect(await reads.stateOf(replaced.hash)).toEqual({
      hasOrphanedParent: false,
    });
    // The replaced block's proposal wins every tie-break but the chain.
    await propose(131, replaced.archive.root.toString(), { l1Block: 2000 });
    await propose(131, canonical.archive.root.toString(), {
      l1Block: 1900,
      isFinalized: false,
    });

    const shownCanonical = proposalOf(canonical, 1900);
    expect(await shown([first, canonical])).toEqual([
      shownCanonical,
      shownCanonical,
    ]);
    expect(await shownAt(replaced.hash)).toBeUndefined();
  });

  it("of two blocks of one checkpoint that both carry a proposal, a block shows a finalized one first, then the later on L1, then the higher block's", async () => {
    const [finalLow, finalHigh] = await checkpointBlocks(1700n, 2, {
      checkpointNumber: 171,
      slotNumber: 2701,
    });
    const [laterLow, laterHigh] = await checkpointBlocks(1800n, 2, {
      checkpointNumber: 181,
      slotNumber: 2801,
    });
    const [higherLow, higherHigh] = await checkpointBlocks(1900n, 2, {
      checkpointNumber: 191,
      slotNumber: 2901,
    });
    for (const b of [
      finalLow,
      finalHigh,
      laterLow,
      laterHigh,
      higherLow,
      higherHigh,
    ]) {
      await store(b);
    }
    // Each winner loses the tie-break after the one that decides it, and the
    // winners sit on both blocks of a pair, so no other order picks all three.
    await propose(171, finalLow.archive.root.toString(), {
      l1Block: 1000,
      isFinalized: false,
    });
    await propose(171, finalHigh.archive.root.toString(), { l1Block: 900 });
    await propose(181, laterLow.archive.root.toString(), { l1Block: 1100 });
    await propose(181, laterHigh.archive.root.toString(), { l1Block: 1000 });
    await propose(191, higherLow.archive.root.toString(), { l1Block: 1000 });
    await propose(191, higherHigh.archive.root.toString(), { l1Block: 1000 });

    expect(await shown([finalLow, laterLow, higherLow])).toEqual([
      proposalOf(finalHigh, 900),
      proposalOf(laterLow, 1100),
      proposalOf(higherHigh, 1000),
    ]);
  });

  it("a block that carries the checkpoint's number in another slot shows nothing", async () => {
    const mislabelled = await buildBlock(1400n, [freshTxHash()], {
      version: VERSION,
      slotNumber: 2400,
      checkpointNumber: 141,
      indexWithinCheckpoint: 0,
    });
    const last = await buildBlock(1401n, [freshTxHash()], {
      version: VERSION,
      parent: mislabelled,
      slotNumber: 2401,
      checkpointNumber: 141,
      indexWithinCheckpoint: 1,
    });
    await store(mislabelled);
    await store(last);
    await propose(141, last.archive.root.toString());

    expect(await shown([mislabelled, last])).toEqual([
      undefined,
      proposalOf(last),
    ]);
  });

  it("a block of the old branch still canonical below a block of the new one shows no proposal of the new branch", async () => {
    const [oldFirst] = await checkpointBlocks(1500n, 1, {
      checkpointNumber: 151,
      slotNumber: 2501,
    });
    const [newFirst, newLast] = await checkpointBlocks(1500n, 2, {
      checkpointNumber: 151,
      slotNumber: 2501,
    });
    // A promoted block demotes a canonical non-parent below it, but an
    // ordered block delivered later below it, as a replay of the old branch's
    // stream is, leaves the canonical block above it alone.
    await store(newLast);
    await store(oldFirst);
    expect(await reads.stateOf(oldFirst.hash)).toBe("canonical");
    expect(await reads.stateOf(newLast.hash)).toBe("canonical");
    expect(await reads.stateOf(newFirst.hash)).toBe("absent");
    await propose(151, newLast.archive.root.toString());

    expect(await shown([oldFirst, newLast])).toEqual([
      undefined,
      proposalOf(newLast),
    ]);
  });

  it("a proposal under another rollup address is not shown", async () => {
    const blocks = await checkpointBlocks(1600n, 1, {
      checkpointNumber: 161,
      slotNumber: 2601,
    });
    await store(blocks[0]);
    await propose(161, blocks[0].archive.root.toString(), {
      l1ContractAddress: `0x${"ee".repeat(20)}`,
    });

    expect(await shown(blocks)).toEqual([undefined]);
  });
});
