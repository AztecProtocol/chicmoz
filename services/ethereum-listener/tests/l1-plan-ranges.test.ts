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
  ).map(({ fromBlock, toBlock, members }) => [
    fromBlock,
    toBlock,
    members.map(({ stream }) => stream).join(","),
  ]);

describe("finalized log ranges", () => {
  // Each case catches a plan that reads a block twice or never for a stream,
  // past the finalized block, or with more queries than its heights need.
  it.each([
    [
      "streams at one height share one range",
      { a: 100n, b: 100n },
      [[100n, 600n, "a,b"]],
    ],
    [
      "a stream inside the lowest range joins it",
      { a: 100n, b: 600n },
      [[100n, 600n, "a,b"]],
    ],
    [
      "a stream past it starts the next",
      { a: 100n, b: 601n },
      [
        [100n, 600n, "a"],
        [601n, 1_101n, "b"],
      ],
    ],
    [
      "a stream far behind gets its own",
      { reset: 0n, a: 9_900n, b: 9_950n },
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
