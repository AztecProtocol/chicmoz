import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import { generateL1TopicName } from "@chicmoz-pkg/message-registry";
import {
  chicmozL1L2ValidatorSchema,
  getL1NetworkId,
} from "@chicmoz-pkg/types";
import {
  type Address,
  type Hex,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  multicall3Abi,
  pad,
  toHex,
} from "viem";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type Reply, createFakeL1Node } from "./fake-l1-node.js";

const seam = vi.hoisted(() => {
  const nodeUrl = "http://l1-node.test/";
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", nodeUrl);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  vi.stubEnv("ATTESTER_BATCH_SIZE", "3");
  vi.stubEnv("ATTESTER_BATCH_DELAY_MS", "0");
  vi.stubEnv("ATTESTER_INITIAL_BACKOFF_MS", "1");
  return {
    nodeUrl,
    published: [] as unknown[],
    sent: [] as { topic: string; key?: string; payload: unknown }[],
  };
});

vi.mock("@chicmoz-pkg/message-bus", () => {
  const record = (
    topic: string,
    key: string | undefined,
    payload: { validators: unknown[] },
  ) => {
    seam.published.push(payload.validators);
    seam.sent.push({ topic, key, payload });
    return Promise.resolve();
  };
  return {
    publishMessage: (topic: string, payload: { validators: unknown[] }) =>
      record(topic, undefined, payload),
    publishKeyedMessage: (
      topic: string,
      key: string,
      payload: { validators: unknown[] },
    ) => record(topic, key, payload),
    generateSvc: () => ({}),
    startSubscribe: () => Promise.resolve(),
  };
});
// The stored L1 contract addresses are the testnet's, whose rollup is ROLLUP.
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

const ROLLUP = getAddress("0x1f435a7f2da358caf887a470faeee7d5d5f4efba");
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const HEIGHT = 12_000_000n;
/** The fake clock when each sweep starts. */
const SWEEP_AT = Date.UTC(2026, 0, 1);
const N = 7;
const BATCH = 3;

const attester = (i: number) =>
  getAddress(pad(toHex(0xb000 + i), { size: 20 }));
const view = (i: number) => ({
  status: i % 4,
  effectiveBalance: BigInt(i + 1) * 10n ** 18n,
  exit: {
    withdrawalId: 0n,
    amount: 0n,
    exitableAt: 0n,
    recipientOrWithdrawer: attester(i),
    isRecipient: false,
    exists: false,
  },
  config: {
    publicKey: { x: BigInt(i), y: BigInt(i) },
    withdrawer: getAddress(pad(toHex(0xc000 + i), { size: 20 })),
  },
});

/** What a rollup read answers, or undefined to revert. */
let rollupRead: (data: Hex) => Hex | undefined;
const honestRollup = (data: Hex): Hex | undefined => {
  const { functionName, args } = decodeFunctionData({ abi: RollupAbi, data });
  switch (functionName) {
    case "getActiveAttesterCount":
      return encodeFunctionResult({
        abi: RollupAbi,
        functionName,
        result: BigInt(N),
      });
    case "getAttesterAtIndex":
      return encodeFunctionResult({
        abi: RollupAbi,
        functionName,
        result: attester(Number(args[0])),
      });
    case "getAttesterView": {
      const i = Number(BigInt(args[0]) - 0xb000n);
      return encodeFunctionResult({
        abi: RollupAbi,
        functionName,
        result: view(i),
      });
    }
    default:
      return undefined;
  }
};

/** Each aggregate3 call's inner reads, as decoded. */
const multicalls: { functionName: string; block: unknown }[][] = [];

const node = createFakeL1Node({
  url: seam.nodeUrl,
  call: (to, data, block) => {
    if (to.toLowerCase() === ROLLUP.toLowerCase()) {
      return rollupRead(data);
    }
    if (to.toLowerCase() !== MULTICALL3) {
      return undefined;
    }
    const { args } = decodeFunctionData({ abi: multicall3Abi, data });
    if (args === undefined) {
      return undefined;
    }
    const calls = args[0] as readonly { target: Address; callData: Hex }[];
    multicalls.push(
      calls.map(({ callData }) => ({
        functionName: decodeFunctionData({ abi: RollupAbi, data: callData })
          .functionName,
        block,
      })),
    );
    return encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      // Wrapped: viem reads a bare list as one value per output.
      result: [
        calls.map(({ target, callData }) => {
          const returnData =
            target.toLowerCase() === ROLLUP.toLowerCase()
              ? rollupRead(callData)
              : undefined;
          return {
            success: returnData !== undefined,
            returnData: returnData ?? "0x",
          };
        }),
      ] as never,
    });
  },
});

let multicall3Code: Hex = "0x6080";
const answerCode: Parameters<typeof node.setScript>[0] = ({ method }) =>
  method === "eth_getCode" ? { result: multicall3Code } : undefined;
node.setScript(answerCode);

/** A backup node that answers only Multicall3's code. */
const BACKUP_URL = "http://l1-backup.test/";
const backup = createFakeL1Node({ url: BACKUP_URL });
backup.setScript(answerCode);
const fetchEither = (...args: Parameters<typeof fetch>) => {
  const [input] = args;
  const target = input instanceof Request ? input.url : String(input);
  return (target === BACKUP_URL ? backup : node).fetch(...args);
};

/** A fresh snapshot module, its own state unset. */
const load = async () => {
  vi.resetModules();
  const client = await import("../src/network-client/client/index.js");
  client.initClient();
  const { queryStakingStateAndEmitUpdates } = await import(
    "../src/network-client/client/get-attester-view.js"
  );
  return () =>
    queryStakingStateAndEmitUpdates({
      rollupAddress: ROLLUP,
      latestHeight: HEIGHT,
    });
};

/** What the per-attester reads published for attesters 0 to N - 1. */
const expectedValidators = (rollupAddress: string = ROLLUP) =>
  Array.from({ length: N }, (_, i) => {
    const { config, effectiveBalance, status } = view(i);
    return {
      ...chicmozL1L2ValidatorSchema.parse({
        rollupAddress,
        attester: attester(i),
        stake: effectiveBalance,
        withdrawer: config.withdrawer,
        proposer: config.withdrawer,
        status,
        firstSeenAt: SWEEP_AT,
        latestSeenChangeAt: SWEEP_AT,
      }),
      stake: effectiveBalance.toString(),
    };
  });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchEither);
  vi.useFakeTimers({ toFake: ["Date"], now: SWEEP_AT });
  rollupRead = honestRollup;
  multicall3Code = "0x6080";
  multicalls.splice(0);
  node.calls.splice(0);
  backup.calls.splice(0);
  seam.published.splice(0);
  seam.sent.splice(0);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("attester snapshot", () => {
  // Catches a snapshot that differs from the per-attester reads it replaces,
  // in content or order, or that reads per attester again.
  it("publishes every attester in index order with two multicalls per batch, all at the snapshot's block", async () => {
    const snapshot = await load();
    await snapshot();
    expect(seam.published).toStrictEqual([expectedValidators()]);
    const batches = Math.ceil(N / BATCH);
    expect(node.calls.map(({ method }) => method)).toEqual([
      "eth_call", // getActiveAttesterCount
      "eth_getCode",
      ...Array.from({ length: 2 * batches }, () => "eth_call"),
    ]);
    expect(
      multicalls.map((calls) => [calls[0].functionName, calls.length]),
    ).toEqual([
      ["getAttesterAtIndex", 3],
      ["getAttesterView", 3],
      ["getAttesterAtIndex", 3],
      ["getAttesterView", 3],
      ["getAttesterAtIndex", 1],
      ["getAttesterView", 1],
    ]);
    expect(new Set(multicalls.flat().map(({ block }) => block))).toStrictEqual(
      new Set([toHex(HEIGHT)]),
    );
  });

  // Catches validators of one snapshot stamped at different times, which the
  // API would read as changes of different ages and date exits by the
  // latest, or a snapshot published without the network's key, which can
  // reach the API out of order.
  it("stamps every validator with the sweep's one time though the clock moves between batches, and publishes it under the network's key", async () => {
    const snapshot = await load();
    rollupRead = (data) => {
      const { functionName, args } = decodeFunctionData({
        abi: RollupAbi,
        data,
      });
      if (functionName === "getAttesterAtIndex" && args[0] === BigInt(BATCH)) {
        vi.setSystemTime(SWEEP_AT + 60_000);
      }
      return honestRollup(data);
    };
    await snapshot();
    expect(seam.sent).toStrictEqual([
      {
        topic: generateL1TopicName(
          "TESTNET",
          getL1NetworkId("TESTNET"),
          "L1_L2_VALIDATOR_EVENT",
        ),
        key: "TESTNET",
        payload: {
          rollupAddress: ROLLUP,
          observedAt: SWEEP_AT,
          validators: expectedValidators(),
        },
      },
    ]);
  });

  // Catches a failed read inside a multicall left out of the snapshot, which
  // would publish a validator set missing a member.
  it("a read that fails inside a multicall fails its batch, which is read again before the snapshot is published", async () => {
    const snapshot = await load();
    let failures = 1;
    rollupRead = (data) => {
      const { functionName, args } = decodeFunctionData({
        abi: RollupAbi,
        data,
      });
      if (
        functionName === "getAttesterView" &&
        args[0] === attester(4) &&
        failures-- > 0
      ) {
        return undefined;
      }
      return honestRollup(data);
    };
    await snapshot();
    expect(seam.published).toStrictEqual([expectedValidators()]);
    // The second batch is read twice: its addresses and its views again.
    expect(multicalls).toHaveLength(8);
  });

  // Catches the sweep depending on the governance addresses, whose reads can
  // fail where the rollup's succeed.
  it("the sweep reads the stored rollup at the finalized block and nothing of governance", async () => {
    vi.resetModules();
    const client = await import("../src/network-client/client/index.js");
    client.initClient();
    const { getAttestersView } = await import(
      "../src/network-client/client/get-attester-view.js"
    );
    node.setFinalized(HEIGHT);
    // The fake node reverts every read of any contract but the rollup.
    await getAttestersView();
    // The rollup's address as stored, as the sweep has always published it.
    expect(seam.published).toStrictEqual([
      expectedValidators(ROLLUP.toLowerCase()),
    ]);
  });

  // Catches a chain without Multicall3 publishing an empty or partial set, or
  // its absence remembered past the sweep that found it.
  it.each<Hex>(["0x", "0x0"])(
    "without Multicall3 at the snapshot's block (code %s), fails naming it, publishes nothing, and asks again next sweep",
    async (code) => {
      const snapshot = await load();
      multicall3Code = code;
      await expect(snapshot()).rejects.toThrow(/Multicall3 has no code/);
      expect(seam.published).toEqual([]);
      expect(multicalls).toEqual([]);
      multicall3Code = "0x6080";
      await snapshot();
      expect(seam.published).toStrictEqual([expectedValidators()]);
    },
  );

  // Catches the Multicall3 probe failing the sweep on the L1 client alone,
  // when every other attester read falls back to the backup client.
  it.each<[string, Reply]>([
    [
      "fails to answer",
      { error: { code: -32601, message: "no eth_getCode here" } },
    ],
    ["answers no code", { result: "0x" }],
  ])(
    "asks the backup client for Multicall3's code when the L1 client %s",
    async (_case, reply) => {
      vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", BACKUP_URL);
      try {
        const snapshot = await load();
        node.setScript(({ method }) =>
          method === "eth_getCode" ? reply : undefined,
        );
        await snapshot();
        expect(seam.published).toStrictEqual([expectedValidators()]);
        expect(backup.callsOf("eth_getCode")).toHaveLength(1);
      } finally {
        vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", undefined);
        node.setScript(answerCode);
      }
    },
  );
});
