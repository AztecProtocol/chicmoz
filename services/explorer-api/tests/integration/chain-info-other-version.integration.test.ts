import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent as event } from "./support/fixtures.js";

const TIMING = { slotDuration: 36, genesisTime: 1_700_000_000 };
const VERSION = event.chainInfo.rollupVersion;

// Its own file: observing a newer version changes the current version of
// the database and of this process, which outlive a test.
describe("GET /l2/info under another rollup version", () => {
  let api: ExplorerApiForTest;
  /** The answer's version and timing, read past the cache and leaving none. */
  let served: () => Promise<Record<string, unknown>>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const key = `${api.namespace}-SANDBOX-l2-chain-info`;
    served = async () => {
      const res = await api.request.get("/l2/info");
      await api.stack.exec("redis", ["redis-cli", "DEL", key]);
      expect(res.status).toBe(200);
      const { rollupVersion, slotDuration, genesisTime } = JSON.parse(
        res.text,
      ) as Record<string, unknown>;
      return { rollupVersion, slotDuration, genesisTime };
    };
    const { stakingAssetInfoHandler } = await import(
      "../../src/events/received/on-staking-asset-info.js"
    );
    // Version V's chain info with its slot timing, as the ethereum-listener sends it.
    await deliver(stakingAssetInfoHandler, {
      chainInfo: { ...event.chainInfo, epochDuration: 32, ...TIMING },
    });
  });

  afterAll(async () => {
    await api?.close();
  });

  it("leaves the slot timing out while a newer version is current, and leaves version V current after", async () => {
    const { getCurrentRollupVersion, observeRollupVersion } = await import(
      "../../src/svcs/database/controllers/l2/chain-info/rollup-version-cache.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { and, eq } = await import("drizzle-orm");
    const { l2RollupVersionObservationTable: observed } = await import(
      "../../src/svcs/database/schema/l2/rollup-version-observation.js"
    );
    expect(await served()).toEqual({ rollupVersion: String(VERSION), ...TIMING });

    // A block of the next version arrives before its chain info.
    await observeRollupVersion({
      l2NetworkId: "SANDBOX",
      rollupVersion: VERSION + 1n,
      source: "block",
    });
    try {
      expect(await served()).toEqual({
        rollupVersion: String(VERSION + 1n),
        slotDuration: undefined,
        genesisTime: undefined,
      });
    } finally {
      await getDb()
        .delete(observed)
        .where(
          and(
            eq(observed.l2NetworkId, "SANDBOX"),
            eq(observed.rollupVersion, String(VERSION + 1n)),
          ),
        );
      await getCurrentRollupVersion("SANDBOX", { bypassCache: true });
    }
    expect(await served()).toEqual({ rollupVersion: String(VERSION), ...TIMING });
  });
});
