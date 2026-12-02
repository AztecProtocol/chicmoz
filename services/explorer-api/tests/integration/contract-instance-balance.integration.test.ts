import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

const ADDRESS = `0x${"0c".repeat(32)}`;
const HISTORY_LIMIT = 1000;
const T0 = Date.UTC(2026, 0, 1);

describe("contract instance balance history", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("serves the newest snapshots when there are more than the route keeps, oldest first", async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { contractInstanceBalance } = await import(
      "../../src/svcs/database/schema/contract-instance-balance/index.js"
    );
    // One snapshot more than the limit, one second apart; balance i + 1 at T0 + i s.
    await getDb()
      .insert(contractInstanceBalance)
      .values(
        Array.from({ length: HISTORY_LIMIT + 1 }, (_, i) => ({
          contractAddress: ADDRESS,
          balance: String(i + 1),
          timestamp: T0 + i * 1000,
        })),
      );

    const res = await api.request.get(
      `/l2/contract-instances/${ADDRESS}/balance/history`,
    );

    const history = res.body as { balance: string; timestamp: number }[];
    expect([res.status, history.length, history[0], history.at(-1)]).toEqual([
      200,
      HISTORY_LIMIT,
      expect.objectContaining({ balance: "2", timestamp: T0 + 1000 }),
      expect.objectContaining({
        balance: String(HISTORY_LIMIT + 1),
        timestamp: T0 + HISTORY_LIMIT * 1000,
      }),
    ]);
  });
});
