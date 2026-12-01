import { Fr } from "@aztec-labs/foundation/curves/bn254";
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees";
import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BuiltBlock,
  buildBlock,
  catchupEvent,
  freshTxHash,
  orderedEvent,
  withPlacement,
} from "./support/blocks.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

// Out of the index column's range: parses as no placement.
const NO_INDEX = 2 ** 31;

// An ordered block demotes every canonical block above its height, so the
// cases use ascending heights, apart from each other, in file order.
describe("a stored block's checkpoint placement on redelivery", () => {
  let api: ExplorerApiForTest;
  let ordered: (b: BuiltBlock) => Promise<void>;
  let catchup: (b: BuiltBlock) => Promise<void>;
  let placementOf: (
    b: BuiltBlock,
  ) => Promise<[bigint | null, number | null] | undefined>;
  let archiveRootOf: (b: BuiltBlock) => Promise<string | undefined>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { blockHandler, catchupHandler } = await import(
      "../../src/events/received/on-block/index.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { eq } = await import("drizzle-orm");
    const { archive, l2Block } = await import(
      "../../src/svcs/database/schema/l2block/index.js"
    );
    ordered = (b) => deliver(blockHandler, orderedEvent(b));
    catchup = (b) => deliver(catchupHandler, catchupEvent(b));
    placementOf = async (b) => {
      const [row] = await getDb()
        .select({
          checkpointNumber: l2Block.checkpointNumber,
          indexWithinCheckpoint: l2Block.indexWithinCheckpoint,
        })
        .from(l2Block)
        .where(eq(l2Block.hash, b.hash));
      return row && [row.checkpointNumber, row.indexWithinCheckpoint];
    };
    archiveRootOf = async (b) => {
      const [row] = await getDb()
        .select({ root: archive.root })
        .from(archive)
        .where(eq(archive.fk, b.hash));
      return row?.root;
    };
  });

  afterAll(async () => {
    await api?.close();
  });

  it("the ordered copy corrects a wrong stored pair and fills a stored NULL pair", async () => {
    const wrong = await buildBlock(300n, [freshTxHash()]);
    await ordered(withPlacement(wrong, 7, 3));
    expect(await placementOf(wrong)).toEqual([7n, 3]);
    await ordered(withPlacement(wrong, 300, 0));
    expect(await placementOf(wrong)).toEqual([300n, 0]);

    const missing = await buildBlock(310n, [freshTxHash()]);
    await ordered(withPlacement(missing, 310, NO_INDEX));
    expect(await placementOf(missing)).toEqual([null, null]);
    await ordered(withPlacement(missing, 310, 1));
    expect(await placementOf(missing)).toEqual([310n, 1]);
  });

  it("a catch-up copy changes neither a stored pair nor a stored NULL pair", async () => {
    const placed = await buildBlock(320n, [freshTxHash()]);
    await ordered(withPlacement(placed, 320, 0));
    const missing = await buildBlock(330n, [freshTxHash()]);
    await ordered(withPlacement(missing, 330, NO_INDEX));

    await catchup(withPlacement(placed, 9, 9));
    await catchup(withPlacement(missing, 330, 0));

    expect(await placementOf(placed)).toEqual([320n, 0]);
    expect(await placementOf(missing)).toEqual([null, null]);
  });

  it("an ordered copy without a placement leaves the stored pair", async () => {
    const placed = await buildBlock(340n, [freshTxHash()]);
    await ordered(withPlacement(placed, 340, 0));

    await ordered(withPlacement(placed, 340, NO_INDEX));

    expect(await placementOf(placed)).toEqual([340n, 0]);
  });

  it("the ordered copy corrects the index under the same checkpoint number, and the archive root with it", async () => {
    const placed = await buildBlock(350n, [freshTxHash()]);
    await ordered(withPlacement(placed, 350, 0));
    expect(await placementOf(placed)).toEqual([350n, 0]);
    expect(await archiveRootOf(placed)).toBe(placed.archive.root.toString());
    const replay = withPlacement(placed, 350, 2, {
      archive: new AppendOnlyTreeSnapshot(
        Fr.random(),
        placed.archive.nextAvailableLeafIndex,
      ),
    });

    await ordered(replay);

    expect(await placementOf(placed)).toEqual([350n, 2]);
    expect(await archiveRootOf(placed)).toBe(replay.archive.root.toString());
  });
});
