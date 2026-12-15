import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import { chicmozL1L2ValidatorSchema } from "@chicmoz-pkg/types";
import { type Abi, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Reads the testnet's contracts on Sepolia through SEPOLIA_RPC_URL; skipped
// without it. About 70 read requests.
const seam = vi.hoisted(() => {
  const url = process.env.SEPOLIA_RPC_URL;
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", url ?? "http://unused.test/");
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  vi.stubEnv("ATTESTER_BATCH_DELAY_MS", "0");
  return { url, published: [] as unknown[][] };
});

vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: (_topic: string, payload: { validators: unknown[] }) => {
    seam.published.push(payload.validators);
    return Promise.resolve();
  },
  publishKeyedMessage: (
    _topic: string,
    _key: string,
    payload: { validators: unknown[] },
  ) => {
    seam.published.push(payload.validators);
    return Promise.resolve();
  },
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
// The stored L1 contract addresses are the testnet's.
vi.mock("@chicmoz-pkg/postgres-helper", async () => {
  const harness = await import("@chicmoz/test-harness");
  const { l1ContractAddresses } = harness.loadFixture(
    "testnet",
    "node-info",
    "node-info",
  ).data.result;
  return {
    generateSvc: () => ({}),
    getDb: () => ({
      select: () => ({
        from: () => ({
          // Awaited without a WHERE: no finalized height stored.
          then: (resolve: (rows: { height: null }[]) => unknown) =>
            resolve([{ height: null }]),
          where: () => ({
            limit: () => Promise.resolve([{ addresses: l1ContractAddresses }]),
          }),
        }),
      }),
    }),
  };
});
vi.mock("../src/logger.js", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
}));

describe.skipIf(seam.url === undefined)(
  "the testnet's contracts on Sepolia",
  () => {
    let client: typeof import("../src/network-client/client/index.js");
    let contracts: Awaited<
      ReturnType<
        (typeof import("../src/network-client/contracts/index.js"))["getL1Contracts"]
      >
    >;

    beforeAll(async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      client = await import("../src/network-client/client/index.js");
      client.initClient();
      contracts = await (
        await import("../src/network-client/contracts/index.js")
      ).getL1Contracts();
    });
    afterAll(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    // Catches a difference that only real logs show: a node's answer, field or
    // ordering that the fakes do not have.
    it("hands every stream the logs its own read gave it, over the last 501 finalized blocks", async () => {
      const reads = await import(
        "../src/svcs/poller-finalized-events/read-logs.js"
      );
      const { buildEventRoutes } = await import(
        "../src/network-client/contracts/event-routes.js"
      );
      // Recent, so a node that prunes old logs still has them.
      const toBlock = await client.getLatestFinalizedHeight();
      const fromBlock = toBlock - 500n;
      const routes = buildEventRoutes(contracts);
      const logs = await reads.readLogs(
        {
          addresses: [...new Set(routes.map(({ address }) => address))],
          topics: routes.map(({ topic0 }) => topic0),
        },
        fromBlock,
        toBlock,
      );
      expect(logs.length).toBeGreaterThan(0);
      for (const route of routes) {
        const own = await client.getPublicHttpClient().getContractEvents({
          address: route.address,
          abi: contracts[route.contractName].abi as Abi,
          eventName: route.eventName,
          fromBlock,
          toBlock,
        });
        expect(reads.logsOfRoute(route, logs)).toStrictEqual(own);
      }
    });

    // Catches a multicall snapshot that differs from the per-attester reads.
    it("publishes the attesters the per-attester reads give, at one block", async () => {
      const { queryStakingStateAndEmitUpdates } = await import(
        "../src/network-client/client/get-attester-view.js"
      );
      const blockNumber = await client.getLatestFinalizedHeight();
      await queryStakingStateAndEmitUpdates({
        rollupAddress: contracts.rollup.address,
        latestHeight: blockNumber,
      });
      const [published] = seam.published;
      const read = client.getPublicHttpClient();
      const rollup = contracts.rollup.address;
      const count = Number(
        await read.readContract({
          address: rollup,
          abi: RollupAbi,
          functionName: "getActiveAttesterCount",
          blockNumber,
        }),
      );
      expect(published).toHaveLength(count);
      const sample = [0, 1, 2, count - 2, count - 1].filter(
        (i, at, all) => i >= 0 && i < count && all.indexOf(i) === at,
      );
      for (const i of sample) {
        const attester: Address = await read.readContract({
          address: rollup,
          abi: RollupAbi,
          functionName: "getAttesterAtIndex",
          args: [BigInt(i)],
          blockNumber,
        });
        const view = await read.readContract({
          address: rollup,
          abi: RollupAbi,
          functionName: "getAttesterView",
          args: [attester],
          blockNumber,
        });
        expect(published[i]).toStrictEqual({
          ...chicmozL1L2ValidatorSchema.parse({
            rollupAddress: rollup,
            attester,
            stake: view.effectiveBalance,
            withdrawer: view.config.withdrawer,
            proposer: view.config.withdrawer,
            status: view.status,
          }),
          stake: view.effectiveBalance.toString(),
        });
      }
    });
  },
);
