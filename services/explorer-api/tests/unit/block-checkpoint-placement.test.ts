import { blockFromBuffer, parseBlock } from "@chicmoz-pkg/backend-utils";
import { type ChicmozL2Block } from "@chicmoz-pkg/types";
import { loadFixture } from "@chicmoz/test-harness";
import { beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("../../src/logger.js", () => ({ logger }));

const { store } = await import(
  "../../src/svcs/database/controllers/l2block/store.js"
);
const { l2Block } = await import(
  "../../src/svcs/database/schema/l2block/index.js"
);

type DbTx = Parameters<typeof store>[0];

const { hex, expected } = loadFixture(
  "testnet",
  "l2-block",
  "block-46972",
).data;

// A block's bytes end with its index within the checkpoint, a uint32.
const withIndex = (index: number) =>
  hex.slice(0, -8) + index.toString(16).padStart(8, "0");

/** The values `store` hands to the `l2Block` insert. */
const storedRow = async (block: ChicmozL2Block) => {
  const inserts: { table: unknown; values: Record<string, unknown> }[] = [];
  const dbTx = {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table, values });
        return Promise.resolve();
      },
    }),
  } as unknown as DbTx;
  await store(dbTx, block, 0);
  return inserts.find((i) => i.table === l2Block)?.values;
};

describe("a block's checkpoint placement", () => {
  beforeEach(() => {
    logger.warn.mockClear();
  });

  it("parses and stores as neither field when the node's index does not fit its column", async () => {
    const block = await parseBlock(blockFromBuffer(withIndex(2 ** 31)));
    expect([block.checkpointNumber, block.indexWithinCheckpoint]).toEqual([
      null,
      null,
    ]);

    expect(await storedRow(block)).toMatchObject({
      hash: expected.hash,
      checkpointNumber: null,
      indexWithinCheckpoint: null,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("no valid checkpoint placement"),
    );
  });

  // parseBlock never hands one over; the table's writer pairs whatever it gets.
  it("is stored as neither field for a block with a number and no index", async () => {
    const block = await parseBlock(blockFromBuffer(hex));
    expect(
      await storedRow({ ...block, indexWithinCheckpoint: null }),
    ).toMatchObject({ checkpointNumber: null, indexWithinCheckpoint: null });
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
