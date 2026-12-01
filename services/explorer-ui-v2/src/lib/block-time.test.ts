import { describe, expect, it } from "vitest";
import { blockRhythm, describeRhythm, msPerBlock } from "./block-time";

const SLOT = 72_000;
const T = 1_795_107_312_000;

// `sizes[i]` blocks carrying the start of slot `slots[i]`.
const checkpoints = (slots: number[], sizes: number[], orphan = false) =>
  slots.flatMap((slot, i) =>
    Array.from({ length: sizes[i] }, () => ({
      timestamp: T + slot * SLOT,
      orphan,
    })),
  );

const lineOf = (blocks: { timestamp: number; orphan?: boolean }[]) => {
  const rhythm = blockRhythm(blocks);
  return rhythm && describeRhythm(rhythm);
};

const MIXED = checkpoints([0, 1, 2, 4, 5, 6], [2, 5, 1, 3, 4, 3]);

describe("blockRhythm", () => {
  it("reads one block per slot as exact", () => {
    const oneEach = checkpoints(
      Array.from({ length: 20 }, (_, i) => i),
      Array.from({ length: 20 }, () => 1),
    );

    expect(lineOf(oneEach)).toBe("1 block per 72 s slot");
  });

  it("reads a mixed list as about its mean, over a slot that is its most common gap", () => {
    expect(lineOf(MIXED)).toBe("about 3 blocks per 72 s slot");
  });

  it("takes the slot from the most common gap, not the first or the smallest", () => {
    // Gaps of 144, 72, 30, 72, 72 and 144 s.
    const at = [0, 144, 216, 246, 318, 390, 534];

    expect(
      lineOf(at.map((seconds) => ({ timestamp: T + seconds * 1_000 }))),
    ).toBe("1 block per 72 s slot");
  });

  it("ignores orphaned blocks", () => {
    const orphans = [
      ...checkpoints([0], [4], true),
      { timestamp: T + SLOT / 2, orphan: true },
    ];

    expect(lineOf([...MIXED, ...orphans])).toBe(lineOf(MIXED));
  });

  it("has no rhythm below two distinct timestamps, or with a gap that is not a finite number", () => {
    expect([
      lineOf([]),
      lineOf(checkpoints([3], [5])),
      lineOf([...checkpoints([0, 1], [1, 1]), { timestamp: Infinity }]),
    ]).toEqual([undefined, undefined, undefined]);
  });
});

describe("msPerBlock", () => {
  it("is the mean time per block, the blocks of a checkpoint sharing its timestamp", () => {
    expect(msPerBlock(checkpoints([0, 1, 2], [6, 6, 6]))).toBe(12_000);
  });
});
