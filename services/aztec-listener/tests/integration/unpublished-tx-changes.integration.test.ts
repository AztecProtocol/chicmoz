import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type Tx } from "@aztec-labs/aztec.js/tx";
import { type L2Block } from "@aztec-labs/stdlib/block";
import { attach, createDatabase } from "@chicmoz/test-harness";
import { type MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import { type HexString } from "@chicmoz-pkg/types";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import {
  createMockAztecTx,
  createMockL2Block,
  mockNetworkClient,
} from "../mocks/index.js";
import { TEMPLATE_DB } from "./support/constants.js";

type TxsEvent = { txs: { txHash: string; birthTimestamp?: number }[] };

const publish = vi.hoisted(() =>
  vi.fn<(type: string, message: TxsEvent) => Promise<void>>(),
);
vi.mock("../../src/svcs/message-bus/index.js", () => ({
  publishMessage: publish,
  publishKeyedMessage: () => Promise.resolve(),
}));
vi.mock("../../src/svcs/poller/network-client/index.js", () => ({
  getBlock: mockNetworkClient.getBlock,
  getLatestProvenHeight: mockNetworkClient.getLatestProvenHeight,
}));

/** What runs between the next read of the stored txs and its reader. */
const afterRead = vi.hoisted(() => ({
  next: undefined as (() => Promise<unknown>) | undefined,
}));
vi.mock("../../src/svcs/database/txs.controller.js", async (importOriginal) => {
  const controller =
    await importOriginal<
      typeof import("../../src/svcs/database/txs.controller.js")
    >();
  return {
    ...controller,
    getTxs: async (...args: Parameters<typeof controller.getTxs>) => {
      const txs = await controller.getTxs(...args);
      const work = afterRead.next;
      afterRead.next = undefined;
      await work?.();
      return txs;
    },
  };
});

const loadModules = async () => ({
  pending: await import("../../src/events/emitted/on-pending-txs.js"),
  blocks: await import("../../src/events/emitted/index.js"),
  proven: await import(
    "../../src/svcs/poller/pollers/block_poller/handle-proven-block-txs.js"
  ),
  verifier: await import(
    "../../src/svcs/poller/pollers/dropped-tx-verifier.js"
  ),
  txs: await import("../../src/svcs/database/txs.controller.js"),
  schema: await import("../../src/svcs/database/schema.js"),
  postgres: await import("@chicmoz-pkg/postgres-helper"),
});

let modules: Awaited<ReturnType<typeof loadModules>>;
let database: MicroserviceBaseSvc;

beforeAll(async () => {
  const stack = attach(inject("harnessStack"));
  const dbName = `t_${randomBytes(4).toString("hex")}`;
  await createDatabase(stack, dbName, { template: TEMPLATE_DB });
  Object.assign(process.env, stack.env, {
    POSTGRES_DB_NAME: dbName,
    L2_NETWORK_ID: "SANDBOX",
    // A tx is suspected, and then dropped, as soon as the mempool misses it.
    MEMPOOL_SYNC_GRACE_PERIOD_MS: "0",
    DROPPED_TX_AGE_THRESHOLD_MS: "0",
  });
  // These modules read their environment at import.
  const { MicroserviceBaseSvcState, setLogger, setSvcState } = await import(
    "@chicmoz-pkg/microservice-base"
  );
  const { logger } = await import("../../src/logger.js");
  setLogger(logger);
  ({ databaseService: database } = await import(
    "../../src/svcs/database/index.js"
  ));
  setSvcState(database.svcId, MicroserviceBaseSvcState.INITIALIZING);
  await database.init();
  setSvcState(database.svcId, MicroserviceBaseSvcState.UP);
  modules = await loadModules();
});

afterAll(async () => {
  await database.shutdown();
});

describe("a tx's change to pending or dropped, on Postgres", () => {
  let hash: HexString;
  /** The events the broker acknowledged, in the order it did. */
  let acknowledged: string[];

  const poll = (mempool: string[]) =>
    modules.pending.onPendingTxs(
      mempool.map((txHash) =>
        createMockAztecTx(txHash, `0x${"11".repeat(32)}`),
      ) as unknown as Tx[],
    );
  /** One run of the verifier, whose recent blocks hold no tx. */
  const verify = () => modules.verifier.verifyDroppedTransactions();
  const mine = async () => {
    const block = createMockL2Block(1, [hash]) as unknown as L2Block;
    Object.assign(block.header.globalVariables, { feeRecipient: "0xfee" });
    await modules.blocks.onOrderedBlock(block, 1);
    expect(await state()).toBe("proposed");
    await modules.proven.handleProvenTransactions(
      block,
      () => Promise.resolve({ toBigInt: () => 1n }) as never,
    );
  };
  const state = async () =>
    (await modules.txs.getTxsByHashes([hash]))[0]?.txState;
  /** The events published since the last call, rejected ones included. */
  const sent = () => {
    const types = publish.mock.calls.map(([type]) => type);
    publish.mockClear();
    return types;
  };
  const suspect = async () => {
    await poll([hash]);
    await poll([]);
    expect(await state()).toBe("suspected_dropped");
    sent();
  };
  const drop = async () => {
    await suspect();
    await verify();
    expect(await state()).toBe("dropped");
    sent();
  };
  const noBroker = () => publish.mockRejectedValueOnce(new Error("no broker"));
  /** `work` runs while the next publish waits for the broker. */
  const duringPublish = (work: () => Promise<unknown>) =>
    publish.mockImplementationOnce(async (type) => {
      await work();
      acknowledged.push(type);
    });
  /** `second` starts while the publish of `first` waits, whose turn it is. */
  const inTurns = async (
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) => {
    let waiting: Promise<unknown> | undefined;
    duringPublish(() => {
      waiting = second();
      // Time enough to get ahead of `first`, were it not to wait.
      return Promise.race([waiting, sleep(200)]);
    });
    await first();
    expect(waiting).toBeDefined();
    await waiting;
  };

  beforeEach(async () => {
    await modules.postgres.getDb().delete(modules.schema.txsTable);
    hash = `0x${randomBytes(32).toString("hex")}`;
    acknowledged = [];
    afterRead.next = undefined;
    publish.mockReset().mockImplementation((type) => {
      acknowledged.push(type);
      return Promise.resolve();
    });
    mockNetworkClient.getLatestProvenHeight.mockReset().mockResolvedValue(0);
  });

  it("is published again by the next poll or run when its publish rejects, and once only", async () => {
    noBroker();
    await poll([hash]);
    await sleep(2);
    await poll([hash]);
    const births = publish.mock.calls.map(
      ([, { txs }]) => txs[0].birthTimestamp,
    );
    expect(births[1]).toBe(births[0]);
    await poll([hash]);
    expect(sent()).toEqual(["PENDING_TXS_EVENT", "PENDING_TXS_EVENT"]);

    await poll([]);
    noBroker();
    await verify();
    expect(await state()).toBe("suspected_dropped");
    await verify();
    expect(sent()).toEqual(["DROPPED_TXS_EVENT", "DROPPED_TXS_EVENT"]);
    expect(await state()).toBe("dropped");

    noBroker();
    await poll([hash]);
    await poll([hash]);
    await poll([hash]);
    expect(sent()).toEqual(["PENDING_TXS_EVENT", "PENDING_TXS_EVENT"]);
  });

  it.each([
    ["a new tx", () => Promise.resolve(), () => poll([hash])],
    ["a tx missing for a while", () => suspect(), () => poll([hash])],
    ["a tx resubmitted once dropped", () => drop(), () => poll([hash])],
    ["a tx about to be dropped", () => suspect(), () => verify()],
  ])(
    "leaves %s proven when its block is handled while the publish waits",
    async (_, arrange, act) => {
      await arrange();
      duringPublish(mine);
      await act();

      expect(await state()).toBe("proven");
      expect(sent()).toContain("CONTRACT_INSTANCE_BALANCE_EVENT");
      await poll([hash]);
      expect(sent()).toEqual([]);
    },
  );

  it("leaves a tx proven when its block is handled between a poll's read and its store", async () => {
    await suspect();
    afterRead.next = mine;
    await poll([hash]);

    expect(await state()).toBe("proven");
  });

  it("is proposed for a tx that is dropped while its block is handled", async () => {
    await suspect();
    afterRead.next = verify;
    await mine();

    expect(sent()).toContain("DROPPED_TXS_EVENT");
    expect(await state()).toBe("proven");
  });

  it.each([
    [
      "during the verifier's block reads",
      async () => {
        mockNetworkClient.getLatestProvenHeight.mockImplementationOnce(
          async () => {
            await poll([hash]);
            return 0;
          },
        );
        await verify();
      },
    ],
    [
      "while the dropped event waits",
      () => inTurns(verify, () => poll([hash])),
    ],
    [
      "just before the verifier runs",
      () => inTurns(() => poll([hash]), verify),
    ],
  ])(
    "ends with the event of its stored state for a tx resubmitted %s",
    async (_, resubmit) => {
      await suspect();
      await resubmit();
      expect(await state()).toBe("pending");
      expect(acknowledged.at(-1)).toBe("PENDING_TXS_EVENT");

      await poll([]);
      await verify();
      expect(await state()).toBe("dropped");
      expect(acknowledged.at(-1)).toBe("DROPPED_TXS_EVENT");
    },
  );

  // The broker may hold an event whose publish rejects.
  it.each([
    ["new", () => Promise.resolve()],
    ["resubmitted", () => drop()],
  ])(
    "goes on to dropped for a %s tx that leaves the mempool after its publish rejects",
    async (_, arrange) => {
      await arrange();
      noBroker();
      await poll([hash]);
      await poll([]);
      sent();
      await verify();

      expect(sent()).toEqual(["DROPPED_TXS_EVENT"]);
      expect(await state()).toBe("dropped");
    },
  );

  it("keeps the batches published before one that rejects", async () => {
    const mempool = Array.from(
      { length: 60 },
      () => `0x${randomBytes(32).toString("hex")}`,
    );
    publish.mockResolvedValueOnce();
    noBroker();
    await poll(mempool);
    await poll(mempool);

    const batches = publish.mock.calls.map(([, { txs }]) =>
      txs.map(({ txHash }) => txHash),
    );
    expect(batches.map(({ length }) => length)).toEqual([50, 10, 10]);
    expect(new Set([...batches[0], ...batches[2]])).toEqual(new Set(mempool));
  });
});
