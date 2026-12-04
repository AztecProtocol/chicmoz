import { describe, expect, it } from "vitest";
import { planRanges } from "../src/svcs/poller-finalized-events/plan-ranges.js";

const FINALIZED = 10_000n;

const plan = (nextBlocks: Record<string, bigint>) =>
  planRanges(
    Object.entries(nextBlocks).map(([stream, fromBlock]) => ({
      stream,
      fromBlock,
    })),
    FINALIZED,
    500n,
  ).map(({ fromBlock, toBlock, streams }) => [
    fromBlock,
    toBlock,
    streams.join(","),
  ]);

describe("finalized log ranges", () => {
  // Each case catches a plan that reads a block twice or never for a stream,
  // reads past the finalized block, gives a stream another range than it
  // would read alone, or makes more queries than the streams' heights need.
  it.each([
    [
      "streams at one height share one range",
      { a: 100n, b: 100n },
      [[100n, 600n, "a,b"]],
    ],
    [
      "a stream at another height reads its own range, lowest first",
      { b: 600n, a: 100n },
      [
        [100n, 600n, "a"],
        [600n, 1_100n, "b"],
      ],
    ],
    [
      "a stream far behind gets its own range while the others read to the finalized block",
      { reset: 0n, a: 9_900n, b: 9_900n },
      [
        [0n, 500n, "reset"],
        [9_900n, FINALIZED, "a,b"],
      ],
    ],
    [
      "no range passes the finalized block",
      { a: FINALIZED },
      [[FINALIZED, FINALIZED, "a"]],
    ],
    [
      "a stream past the finalized block is left out",
      { a: FINALIZED + 1n },
      [],
    ],
  ])("%s", (_case, nextBlocks, ranges) => {
    expect(plan(nextBlocks)).toEqual(ranges);
  });
});
