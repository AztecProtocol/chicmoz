import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent as event } from "./support/fixtures.js";

describe("chain info", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("is stored by its handler, served by GET /l2/info and cached under the namespace", async () => {
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    await deliver(chainInfoHandler, event);

    const res = await api.request.get("/l2/info");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({
      l2NetworkId: "SANDBOX",
      l1ChainId: 31337,
      l1ContractAddresses: event.chainInfo.l1ContractAddresses,
      protocolContractAddresses: event.chainInfo.protocolContractAddresses,
    });

    const key = `${api.namespace}-SANDBOX-l2-chain-info`;
    expect(
      (await api.stack.exec("redis", ["redis-cli", "EXISTS", key])).trim(),
    ).toBe("1");
  });

  it("leaves the slot timing out of GET /l2/info under another rollup version", async () => {
    const { stakingAssetInfoHandler } = await import(
      "../../src/events/received/on-staking-asset-info.js"
    );
    const { observeRollupVersion } = await import(
      "../../src/svcs/database/controllers/l2/chain-info/rollup-version-cache.js"
    );
    const TIMING = { slotDuration: 36, genesisTime: 1_700_000_000 };
    const served = async () => {
      // GET /l2/info caches by time, not by chain revision.
      await api.stack.exec("redis", [
        "redis-cli",
        "DEL",
        `${api.namespace}-SANDBOX-l2-chain-info`,
      ]);
      const res = await api.request.get("/l2/info");
      expect(res.status).toBe(200);
      const { rollupVersion, slotDuration, genesisTime } = JSON.parse(
        res.text,
      ) as Record<string, unknown>;
      return { rollupVersion, slotDuration, genesisTime };
    };
    const version = event.chainInfo.rollupVersion;
    await deliver(stakingAssetInfoHandler, {
      chainInfo: { ...event.chainInfo, epochDuration: 32, ...TIMING },
    });
    expect(await served()).toEqual({
      rollupVersion: String(version),
      ...TIMING,
    });

    // A block of the next version arrives before its chain info.
    await observeRollupVersion({
      l2NetworkId: "SANDBOX",
      rollupVersion: version + 1n,
      source: "block",
    });
    expect(await served()).toEqual({
      rollupVersion: String(version + 1n),
      slotDuration: undefined,
      genesisTime: undefined,
    });
  });
});
