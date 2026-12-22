import { randomBytes } from "node:crypto";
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
  logger: await import("../../src/logger.js"),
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
    DROPPED_TX_VERIFICATION_INTERVAL_MS: "10",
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

  const poll = (mempool: string[]) =>
    modules.pending.onPendingTxs(
      mempool.map((txHash) =>
        createMockAztecTx(txHash, `0x${"11".repeat(32)}`),
      ) as unknown as Tx[],
    );
  /** One run of the verifier, whose recent blocks hold no tx. */
  const verify = async () => {
    const { logger } = modules.logger;
    const done = Promise.withResolvers<void>();
    const info = vi.spyOn(logger, "info").mockImplementation((message) => {
      if (String(message).includes("as definitively dropped")) {
        done.resolve();
      }
      return logger;
    });
    const error = vi.spyOn(logger, "error").mockImplementation(() => {
      done.resolve();
      return logger;
    });
    mockNetworkClient.getLatestProvenHeight.mockImplementationOnce(() => {
      modules.verifier.stop();
      return Promise.resolve(0);
    });
    modules.verifier.start();
    await done.promise;
    info.mockRestore();
    error.mockRestore();
  };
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
  /** The events published since the last call, and that of a rejected publish. */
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
  const noBroker = () => publish.mockRejectedValueOnce(new Error("no broker"));
  /** `work` runs while the next publish waits for the broker. */
  const duringPublish = (work: () => Promise<unknown>) =>
    publish.mockImplementationOnce(async () => {
      await work();
    });

  beforeEach(async () => {
    await modules.postgres.getDb().delete(modules.schema.txsTable);
    hash = `0x${randomBytes(32).toString("hex")}`;
    publish.mockReset().mockResolvedValue();
  });

  it("is published again by the next poll or run when its publish rejects, and once only", async () => {
    noBroker();
    await poll([hash]);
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
    ["new", () => Promise.resolve(), () => poll([hash])],
    ["resubmitted", () => suspect(), () => poll([hash])],
    ["dropped", () => suspect(), () => verify()],
  ])(
    "leaves a %s tx proven when its block is handled while the publish waits",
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

  it("is pending again, after the dropped event, for a tx resubmitted while that one waits", async () => {
    await suspect();
    duringPublish(() => poll([hash]));
    await verify();
    sent();

    await poll([hash]);
    expect(sent()).toEqual(["PENDING_TXS_EVENT"]);
    expect(await state()).toBe("pending");
  });

  it("goes on to dropped for a tx that left the mempool before it was published as pending", async () => {
    noBroker();
    await poll([hash]);
    await poll([]);
    sent();
    await verify();

    expect(sent()).toEqual(["DROPPED_TXS_EVENT"]);
    expect(await state()).toBe("dropped");
  });
});
