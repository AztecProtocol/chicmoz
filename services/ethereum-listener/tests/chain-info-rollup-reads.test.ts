import { type ChicmozChainInfoEvent } from "@chicmoz-pkg/message-registry";
import { loadFixture } from "@chicmoz/test-harness";
import { chicmozChainInfoSchema } from "@chicmoz-pkg/types";
import { BSON } from "bson";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => {
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  return {
    reads: new Map<string, () => Promise<unknown>>(),
    published: [] as { topic: string; payload: Record<string, unknown> }[],
    errors: [] as string[],
  };
});

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPublicClient: () => ({
    readContract: ({ functionName }: { functionName: string }) =>
      seam.reads.get(functionName)?.() ??
      Promise.reject(new Error(`no answer for ${functionName}`)),
  }),
}));
vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: (topic: string, payload: Record<string, unknown>) => {
    seam.published.push({ topic, payload });
    return Promise.resolve();
  },
  publishKeyedMessage: () => Promise.resolve(),
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
vi.mock("../src/svcs/database/controllers/index.js", () => ({
  storeL1ContractAddresses: () => Promise.resolve(),
}));
vi.mock("../src/svcs/events-watcher/index.js", () => ({
  ensureStarted: () => Promise.resolve(),
}));
vi.mock("../src/logger.js", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: string) => {
      seam.errors.push(message);
    },
  },
}));

afterAll(() => {
  vi.unstubAllEnvs();
});

const { initClient } = await import("../src/network-client/client/index.js");
const { onChainInfo } = await import("../src/events/received/index.js");

// aztec-listener's chain info for the recorded node, as the bus delivers it.
const event = (
  BSON.deserialize(
    BSON.serialize({
      data: {
        chainInfo: chicmozChainInfoSchema.parse({
          l2NetworkId: "TESTNET",
          ...loadFixture("testnet", "node-info", "node-info").data.result,
        }),
      },
    }),
  ) as { data: ChicmozChainInfoEvent }
).data;

const publishedChainInfo = async () => {
  await onChainInfo(event, new AbortController().signal);
  const infos = seam.published.filter(({ topic }) =>
    topic.endsWith("STAKING_ASSET_INFO_EVENT"),
  );
  expect(infos).toHaveLength(1);
  return (infos[0].payload as ChicmozChainInfoEvent).chainInfo;
};

const ROLLUP_READS = {
  getEpochDuration: ["epochDuration", 32n, "epoch duration"],
  getSlotDuration: ["slotDuration", 72n, "slot duration"],
  getGenesisTime: ["genesisTime", 1_795_000_000n, "genesis time"],
} as const;
type RollupRead = keyof typeof ROLLUP_READS;
const SENT = {
  epochDuration: 32,
  slotDuration: 72,
  genesisTime: 1_795_000_000,
};

describe("the rollup's epoch duration and slot timing on the token metadata message", () => {
  beforeEach(() => {
    initClient();
    seam.published.length = 0;
    seam.errors.length = 0;
    seam.reads.clear();
    seam.reads.set("symbol", () => Promise.resolve("STK"));
    seam.reads.set("decimals", () => Promise.resolve(18));
    for (const [functionName, [, value]] of Object.entries(ROLLUP_READS)) {
      seam.reads.set(functionName, () => Promise.resolve(value));
    }
  });

  it("are sent with the token metadata", async () => {
    expect(await publishedChainInfo()).toMatchObject({
      stakingAssetSymbol: "STK",
      ...SENT,
    });
  });

  it.each(Object.keys(ROLLUP_READS) as RollupRead[])(
    "a failing %s leaves out only its value, and the token metadata is still sent",
    async (functionName) => {
      const [field, , name] = ROLLUP_READS[functionName];
      seam.reads.set(functionName, () =>
        Promise.reject(new Error("execution reverted")),
      );
      const chainInfo = await publishedChainInfo();
      expect(chainInfo).toMatchObject({
        stakingAssetSymbol: "STK",
        feeJuiceDecimals: 18,
        ...Object.fromEntries(
          Object.entries(SENT).filter(([key]) => key !== field),
        ),
      });
      expect(chainInfo[field]).toBeUndefined();
      expect(seam.errors).toEqual([
        expect.stringContaining(`Failed to read the ${name}`),
      ]);
    },
  );

  it.each([
    ["getEpochDuration", 0n],
    ["getEpochDuration", 2n ** 31n],
    ["getSlotDuration", 0n],
    ["getSlotDuration", 2n ** 31n],
    ["getGenesisTime", 2n ** 53n],
  ] as const)(
    "a %s of %s, past what its field holds, is left out",
    async (functionName, value) => {
      const [field] = ROLLUP_READS[functionName];
      seam.reads.set(functionName, () => Promise.resolve(value));
      const chainInfo = await publishedChainInfo();
      expect(chainInfo[field]).toBeUndefined();
      expect(chainInfo).toMatchObject(
        Object.fromEntries(
          Object.entries(SENT).filter(([key]) => key !== field),
        ),
      );
    },
  );
});
