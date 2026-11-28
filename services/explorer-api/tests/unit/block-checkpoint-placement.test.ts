import { blockFromBuffer, parseBlock } from "@chicmoz-pkg/backend-utils";
import { loadFixture } from "@chicmoz/test-harness";
import { describe, expect, it, vi } from "vitest";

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

// A block's bytes end with its index within the checkpoint, a uint32.
const withIndex = (hex: string, index: number) =>
  hex.slice(0, -8) + index.toString(16).padStart(8, "0");

describe("store", () => {
  it("stores neither checkpoint field when the node's index does not fit its column", async () => {
    const { hex, expected } = loadFixture(
      "testnet",
      "l2-block",
      "block-46972",
    ).data;
    const block = await parseBlock(blockFromBuffer(withIndex(hex, 2 ** 31)));
    expect(block.checkpointNumber).toBe(BigInt(expected.checkpointNumber));
    expect(block.indexWithinCheckpoint).toBeNull();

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

    expect(inserts.find((i) => i.table === l2Block)?.values).toMatchObject({
      hash: expected.hash,
      checkpointNumber: null,
      indexWithinCheckpoint: null,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("no valid checkpoint placement"),
    );
  });
});
