import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { deliver } from "@chicmoz/test-harness";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
// Erased at compile time: explorer-api modules load only after the environment is set.
import type { CheckpointAnchor } from "../../src/svcs/database/controllers/l2-checkpoint/matched-block.js";
import {
  type BuiltBlock,
  buildBlock,
  freshTxHash,
  orderedEvent,
} from "./support/blocks.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";
import { producerFrameData } from "./support/recorded-blocks.js";

type Message = Record<string, unknown>;

const { chainInfo } = chainInfoEvent;
const VERSION = Number(chainInfo.rollupVersion);
const ROLLUP = chainInfo.l1ContractAddresses.rollupAddress;
const EPOCH_DURATION = 32;
const TIP = 10_000_000;
const prover = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
// The recorded frames, under the new key only.
const frame = (name: string, eventType: string): Message =>
  Object.fromEntries(
    Object.entries(
      producerFrameData(name, eventType, "ethereum-listener") as Message,
    ).filter(([key]) => key !== "l2BlockNumber"),
  );
const PROPOSAL = frame(
  "checkpoint-proposed-33600",
  "L1_L2_BLOCK_PROPOSED_EVENT",
);
const PROOF = frame("proof-verified-33608", "L1_L2_PROOF_VERIFIED_EVENT");

// A proof with end E covers checkpoint N when N <= E < N + 32 and E's
// matched block is in N's epoch. Each case uses checkpoint numbers and
// heights of its own, far apart, so no case's ends reach another's; blocks
// that are not linked are not adjacent, since a block demotes a canonical
// non-parent below it.
describe("the finalized proofs credited to a checkpoint", () => {
  let api: ExplorerApiForTest;
  let blockHandler: EventHandler;
  let proposalHandler: EventHandler;
  let proofHandler: EventHandler;
  let stakingAssetInfoHandler: EventHandler;
  let proofsAt: (
    limit: number,
    ...anchors: CheckpointAnchor[]
  ) => Promise<[string, string][][]>;
  const proofsOf = (...anchors: CheckpointAnchor[]) =>
    proofsAt(256, ...anchors);
  let logger: { error: (message: string) => void };

  /** A stored block of `checkpointNumber` at `height` and its finalized proposal. */
  const checkpoint = async (
    checkpointNumber: number,
    slotNumber: number,
    height: bigint,
  ): Promise<CheckpointAnchor> => {
    const block = await buildBlock(height, [freshTxHash()], {
      version: VERSION,
      slotNumber,
      checkpointNumber,
      indexWithinCheckpoint: 0,
    });
    await deliver(blockHandler, orderedEvent(block, TIP));
    await deliver(proposalHandler, {
      ...PROPOSAL,
      l1ContractAddress: ROLLUP,
      checkpointNumber: String(checkpointNumber),
      archive: block.archive.root.toString(),
    } as unknown as ChicmozMessageBusPayload);
    return {
      version: VERSION,
      checkpointNumber: BigInt(checkpointNumber),
      slot: slotNumber,
      l1ContractAddress: ROLLUP,
    };
  };
  const prove = (
    end: number,
    proverId: string,
    l1Block: number,
    {
      isFinalized = true,
      l1ContractAddress = ROLLUP,
    }: { isFinalized?: boolean; l1ContractAddress?: string } = {},
  ) =>
    deliver(proofHandler, {
      ...PROOF,
      l1ContractAddress,
      checkpointNumber: String(end),
      proverId,
      l1BlockNumber: String(l1Block),
      isFinalized,
    } as unknown as ChicmozMessageBusPayload);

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
    ({ stakingAssetInfoHandler } = await import(
      "../../src/events/received/on-staking-asset-info.js"
    ));
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    ({ logger } = await import("../../src/logger.js"));
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { getCheckpointProofs } = await import(
      "../../src/svcs/database/controllers/l2-checkpoint/proofs.js"
    );
    proofsAt = async (limit, ...anchors) =>
      (
        await getDb().transaction((dbTx) =>
          getCheckpointProofs(dbTx, anchors, limit),
        )
      ).map((proofs) =>
        proofs.map((p) => [String(p.checkpointNumber), p.proverId]),
      );
    // Without an epoch duration: aztec-listener's chain info carries none.
    await deliver(chainInfoHandler, chainInfoEvent);
  });

  afterAll(async () => {
    await api?.close();
  });

  const withEpochDuration = () =>
    deliver(stakingAssetInfoHandler, {
      chainInfo: { ...chainInfo, epochDuration: EPOCH_DURATION },
    });

  it("the epoch duration arriving after the proof makes it appear on the block with no further block or L1 event", async () => {
    await checkpoint(100, 3200, 1000n);
    await prove(100, prover(1), 500);
    const read = async () => {
      const res = await api.request.get("/l2/blocks/1000");
      expect(res.status).toBe(200);
      return res.body as Message;
    };
    const before = await read();
    expect(before.proposedOnL1).toBeDefined();
    expect(before.proofVerifiedOnL1).toBeUndefined();

    await withEpochDuration();
    expect((await read()).proofVerifiedOnL1).toMatchObject({
      proverId: prover(1),
      l1BlockNumber: "500",
      isFinalized: true,
    });
  });

  describe("with the epoch duration stored", () => {
    beforeAll(withEpochDuration);

    it("a proof that is not finalized is not credited, and is once its finalized frame arrives", async () => {
      const anchor = await checkpoint(200, 6400, 2000n);
      await prove(200, prover(1), 600, { isFinalized: false });
      expect(await proofsOf(anchor)).toEqual([[]]);

      await prove(200, prover(1), 610);
      expect(await proofsOf(anchor)).toEqual([[["200", prover(1)]]]);
    });

    it("a proof of the next epoch is not credited; ends N and N+1 of one epoch by two provers are both listed for N, in L1 order, and only the second for N+1", async () => {
      const n = await checkpoint(300, 9600, 3000n);
      const n1 = await checkpoint(301, 9601, 3010n);
      const next = await checkpoint(302, 9632, 3020n);
      await prove(300, prover(1), 720);
      await prove(301, prover(2), 710);
      await prove(302, prover(3), 700);

      expect(await proofsOf(n, n1, next)).toEqual([
        [
          ["301", prover(2)],
          ["300", prover(1)],
        ],
        [["301", prover(2)]],
        [["302", prover(3)]],
      ]);
    });

    it("the bound on the ends holds at the highest checkpoint number", async () => {
      expect(
        await proofsOf({
          version: VERSION,
          checkpointNumber: 2n ** 63n - 1n,
          slot: 0,
          l1ContractAddress: ROLLUP,
        }),
      ).toEqual([[]]);
    });

    it("a proof under another rollup address is not credited", async () => {
      const anchor = await checkpoint(400, 12800, 4000n);
      await prove(400, prover(1), 800, {
        l1ContractAddress: `0x${"ee".repeat(20)}`,
      });
      expect(await proofsOf(anchor)).toEqual([[]]);
    });

    it("a proof whose end's labelled block carries no proposal of the end is not credited", async () => {
      const anchor = await checkpoint(700, 22400, 7000n);
      const end = await buildBlock(7010n, [freshTxHash()], {
        version: VERSION,
        slotNumber: 22401,
        checkpointNumber: 701,
        indexWithinCheckpoint: 0,
      });
      await deliver(blockHandler, orderedEvent(end, TIP));
      // A proposal of the end with another archive root, as a replaced one has.
      const replaced = await buildBlock(7011n, [freshTxHash()]);
      await deliver(proposalHandler, {
        ...PROPOSAL,
        l1ContractAddress: ROLLUP,
        checkpointNumber: "701",
        archive: replaced.archive.root.toString(),
      } as unknown as ChicmozMessageBusPayload);
      await prove(701, prover(1), 1100);

      expect(await proofsOf(anchor)).toEqual([[]]);
    });

    it("no proof is credited through an end that more than 72 canonical blocks carry, and each such end is logged once, however low the limit", async () => {
      const anchor = await checkpoint(500, 16000, 5000n);
      // 73 blocks labelled `end`, the last one matched by its proposal; linked,
      // so that each stays canonical when the next arrives.
      const oversized = async (
        end: number,
        slotNumber: number,
        from: bigint,
      ) => {
        let parent: BuiltBlock | undefined;
        for (let i = 0; i < 73; i++) {
          parent = await buildBlock(from + BigInt(i), [freshTxHash()], {
            version: VERSION,
            parent,
            slotNumber,
            checkpointNumber: end,
            indexWithinCheckpoint: i,
          });
          await deliver(blockHandler, orderedEvent(parent, TIP));
        }
        await deliver(proposalHandler, {
          ...PROPOSAL,
          l1ContractAddress: ROLLUP,
          checkpointNumber: String(end),
          archive: parent?.archive.root.toString(),
        } as unknown as ChicmozMessageBusPayload);
      };
      await oversized(501, 16001, 5100n);
      await oversized(502, 16002, 5200n);
      await prove(501, prover(1), 900);
      await prove(502, prover(2), 901);
      // A second prover of one end: still one report of that end.
      await prove(501, prover(3), 902);
      const errors = vi.spyOn(logger, "error");
      onTestFinished(() => errors.mockRestore());

      expect(await proofsAt(1, anchor)).toEqual([[]]);
      const logged = errors.mock.calls.map(([message]) => message);
      expect(logged).toHaveLength(2);
      expect(logged).toEqual(
        expect.arrayContaining(
          [501, 502].map(
            (end) =>
              `Checkpoint ${end} is carried by more than 72 canonical blocks; no proof is credited through it`,
          ),
        ),
      );
    });

    it("the end bound: an end at N + 31 in N's epoch is credited, and with an epoch of 64 slots an end at N + 32 in N's epoch is not", async () => {
      // With 64 slots the epoch test alone no longer excludes N + 32.
      await deliver(stakingAssetInfoHandler, {
        chainInfo: { ...chainInfo, epochDuration: 64 },
      });
      onTestFinished(withEpochDuration);
      const anchor = await checkpoint(600, 19200, 6000n);
      await checkpoint(631, 19231, 6010n);
      await checkpoint(632, 19232, 6020n);
      await prove(631, prover(1), 1000);
      await prove(632, prover(2), 1001);

      expect(await proofsOf(anchor)).toEqual([[["631", prover(1)]]]);
    });
  });
});
