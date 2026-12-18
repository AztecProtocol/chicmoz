import { describe, expect, it, vi } from "vitest";

// Every parameter the statements bind; the stand-in answers each with no rows.
const bound = vi.hoisted((): unknown[] => []);
vi.mock("@chicmoz-pkg/postgres-helper", async () => {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const client = {
    query: (_query: unknown, params: unknown[] = []) => {
      bound.push(...params);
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
const { INT8_MAX } = await import(
  "../../src/svcs/database/controllers/l2-checkpoint/matched-block.js"
);
const { getBlocksWhereRange } = await import(
  "../../src/svcs/database/controllers/utils.js"
);
const { getTxEffectsByBlockHeight } = await import(
  "../../src/svcs/database/controllers/l2TxEffect/get-tx-effect.js"
);

const pastInt8 = (params: unknown[]) =>
  params.filter((param) => typeof param === "bigint" && param > INT8_MAX);

// Postgres refuses an int8 parameter it cannot hold, so a read at the largest
// height the column holds must bind none past it.
describe("a read at the int8 maximum height", () => {
  it("bounds the block window from it within int8", () => {
    const range = getBlocksWhereRange({ from: INT8_MAX, to: undefined });
    if (range === undefined) {
      throw new Error("a window from a height has a range");
    }

    const { params } = new PgDialect().sqlToQuery(range);

    expect(params).toContain(INT8_MAX);
    expect(pastInt8(params)).toEqual([]);
  });

  it("reads the tx effects of that height within int8", async () => {
    await expect(getTxEffectsByBlockHeight(INT8_MAX)).resolves.toEqual([]);
    expect(bound).toContain(INT8_MAX);
    expect(pastInt8(bound)).toEqual([]);
  });
});
