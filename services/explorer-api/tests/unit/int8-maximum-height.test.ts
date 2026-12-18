import { beforeEach, describe, expect, it, vi } from "vitest";

// Every statement run; the stand-in answers each with no rows.
const statements = vi.hoisted((): { text: string; params: unknown[] }[] => []);
vi.mock("@chicmoz-pkg/postgres-helper", async () => {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const client = {
    query: (query: { text: string }, params: unknown[] = []) => {
      statements.push({ text: query.text, params });
      return Promise.resolve({ rows: [] });
    },
  };
  const db = drizzle(client as never);
  return { getDb: () => db };
});
vi.mock(
  "../../src/svcs/database/controllers/l2/chain-info/rollup-version-cache.js",
  () => ({ getCurrentRollupVersionNumber: () => Promise.resolve(null) }),
);

// The environment module reads this at import.
vi.stubEnv("L2_NETWORK_ID", "SANDBOX");
const { PgDialect } = await import("drizzle-orm/pg-core");
const { DB_MAX_BLOCKS } = await import("../../src/environment.js");
const { INT8_MAX } = await import(
  "../../src/svcs/database/controllers/l2-checkpoint/matched-block.js"
);
const { getBlocksWhereRange } = await import(
  "../../src/svcs/database/controllers/utils.js"
);
const { getTxEffectsByBlockHeight } = await import(
  "../../src/svcs/database/controllers/l2TxEffect/get-tx-effect.js"
);

/** Each comparison of the block height in a statement, with its bound value. */
const heightBounds = (text: string, params: unknown[]) =>
  [...text.matchAll(/"l2Block"\."height" (>=|<=|<|>|=) \$(\d+)/g)].map(
    ([, op, index]) => [op, params[Number(index) - 1]],
  );

const WINDOW = BigInt(DB_MAX_BLOCKS);

beforeEach(() => {
  statements.length = 0;
});

// Postgres refuses an int8 parameter it cannot hold: a window up to the
// largest height must still select exactly its heights.
describe("height windows up to the int8 maximum", () => {
  it.each([
    [10n, 10n + WINDOW - 1n],
    // The first start whose window end, as the height after it, passed int8.
    [INT8_MAX - WINDOW + 1n, INT8_MAX],
    [INT8_MAX, INT8_MAX],
  ])("a block window from %s ends at %s", (from, last) => {
    const range = getBlocksWhereRange({ from, to: undefined });
    if (range === undefined) {
      throw new Error("a window from a height has a range");
    }

    const { sql, params } = new PgDialect().sqlToQuery(range);

    expect(heightBounds(sql, params)).toEqual([
      [">=", from],
      ["<=", last],
    ]);
  });

  it.each([
    [
      10n,
      [
        [">=", 10n],
        ["<", 11n],
      ],
    ],
    [INT8_MAX, [[">=", INT8_MAX]]],
  ])("the tx effects of height %s", async (height, bounds) => {
    await expect(getTxEffectsByBlockHeight(height)).resolves.toEqual([]);
    expect(
      statements.map(({ text, params }) => heightBounds(text, params)),
    ).toEqual([bounds]);
  });
});
