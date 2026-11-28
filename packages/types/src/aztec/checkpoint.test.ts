import { describe, expect, it } from "vitest";
import { jsonStringify } from "../index.js";
import {
  CHECKPOINT_BLOCKS_MAX,
  CHECKPOINT_OTHER_PROPOSALS_MAX,
  CHECKPOINT_PROOFS_MAX,
  chicmozL2CheckpointSchema,
} from "./checkpoint.js";

const hex = (byte: number, bytes = 32) =>
  `0x${byte.toString(16).padStart(2, "0").repeat(bytes)}`;

// Numbers above 2^53 show that no bigint passes through a JS number.
const FIRST_HEIGHT = 2n ** 62n;
const CHECKPOINT = 2n ** 63n - 1n;
const L1_BLOCK = 2n ** 60n;

// A detail at the caps, as explorer-api serializes it: bigints as decimal
// strings, timestamps in ms.
const wireDetail = (blocks: number, proofs: number, otherProposals: number) => ({
  checkpointNumber: CHECKPOINT.toString(),
  slot: 50_000,
  epoch: 1_562,
  status: "proven",
  firstBlock: FIRST_HEIGHT.toString(),
  lastBlock: (FIRST_HEIGHT + BigInt(blocks) - 1n).toString(),
  blockCount: blocks,
  archiveRoot: hex(1),
  proposedOnL1: {
    l1BlockNumber: L1_BLOCK.toString(),
    l1BlockHash: hex(2),
    l1BlockTimestamp: 1_795_000_000_000,
    l1TransactionHash: hex(3),
    l1ContractAddress: hex(4, 20),
    isFinalized: true,
  },
  blocks: Array.from({ length: blocks }, (_, i) => ({
    height: (FIRST_HEIGHT + BigInt(i)).toString(),
    hash: hex(i % 256),
    indexWithinCheckpoint: i,
    txCount: 1,
    timestamp: 1_795_000_000_000 + i,
  })),
  proofs: Array.from({ length: proofs }, (_, i) => ({
    proverId: hex(i % 256, 20),
    lastCheckpointNumber: CHECKPOINT.toString(),
    l1BlockNumber: (L1_BLOCK + BigInt(i)).toString(),
    l1BlockHash: hex(5),
    l1BlockTimestamp: 1_795_000_100_000,
    l1TransactionHash: hex(6),
    isFinalized: true,
  })),
  otherProposals: Array.from({ length: otherProposals }, (_, i) => ({
    archive: hex(i % 256),
    l1BlockNumber: (L1_BLOCK - BigInt(i)).toString(),
    l1TransactionHash: null,
  })),
});

const AT_CAPS = [
  CHECKPOINT_BLOCKS_MAX,
  CHECKPOINT_PROOFS_MAX,
  CHECKPOINT_OTHER_PROPOSALS_MAX,
] as const;

describe("chicmozL2CheckpointSchema", () => {
  it("parses a detail at each hard cap and refuses one more of any list", () => {
    expect(chicmozL2CheckpointSchema.safeParse(wireDetail(...AT_CAPS)).success).toBe(true);
    for (const over of [0, 1, 2]) {
      const counts = AT_CAPS.map((cap, i) => (i === over ? cap + 1 : cap));
      const [blocks, proofs, others] = counts as [number, number, number];
      expect(
        chicmozL2CheckpointSchema.safeParse(wireDetail(blocks, proofs, others))
          .success,
      ).toBe(false);
    }
  });

  it("refuses an L1 hash that carries a path or query delimiter", () => {
    const detail = wireDetail(1, 1, 0);
    for (const hash of [`${hex(2, 31)}/../x`, `${hex(2)}?a=b`]) {
      expect(
        chicmozL2CheckpointSchema.safeParse({
          ...detail,
          proposedOnL1: { ...detail.proposedOnL1, l1BlockHash: hash },
        }).success,
        hash,
      ).toBe(false);
      expect(
        chicmozL2CheckpointSchema.safeParse({
          ...detail,
          proofs: [{ ...detail.proofs[0], l1TransactionHash: hash }],
        }).success,
        hash,
      ).toBe(false);
    }
  });

  it("gives back the same detail after a trip through the wire form", () => {
    const detail = chicmozL2CheckpointSchema.parse(wireDetail(...AT_CAPS));

    expect(detail.checkpointNumber).toBe(CHECKPOINT);
    expect(detail.blocks[1]?.height).toBe(FIRST_HEIGHT + 1n);
    expect(
      chicmozL2CheckpointSchema.parse(JSON.parse(jsonStringify(detail))),
    ).toEqual(detail);
  });
});
