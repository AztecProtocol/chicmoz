import {
  type ChicmozMessageBusPayload,
  type ChicmozMessageBusTopic,
} from "@chicmoz-pkg/message-registry";
import { Kafka, logLevel, type Admin } from "kafkajs";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { rawArtifact, seedClass } from "./support/contracts.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import {
  type PostgresProxy,
  startPostgresProxy,
} from "./support/postgres-proxy.js";
import {
  type SeededJob,
  compileResult,
  readJob,
  seedJob,
} from "./support/source-verification.js";

const faults = vi.hoisted(() => ({
  /** Runs, once, as the handler reads the job's class. */
  next: undefined as (() => void) | undefined,
  /** Rejects, once, the artifact check. */
  check: undefined as Error | undefined,
}));

vi.mock("@chicmoz-pkg/contract-verification", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@chicmoz-pkg/contract-verification")>();
  return {
    ...actual,
    verifyArtifactPayload: (
      ...args: Parameters<typeof actual.verifyArtifactPayload>
    ) => {
      const fault = faults.check;
      faults.check = undefined;
      return fault
        ? Promise.reject(fault)
        : actual.verifyArtifactPayload(...args);
    },
  };
});

vi.mock(
  "../../src/svcs/http-server/routes/controllers/contract-classes.js",
  async (importOriginal) => {
    const actual = await importOriginal<{
      readClassWithArtifact: (...args: never[]) => Promise<unknown>;
    }>();
    return {
      ...actual,
      readClassWithArtifact: (...args: never[]) => {
        const fault = faults.next;
        faults.next = undefined;
        fault?.();
        return actual.readClassWithArtifact(...args);
      },
    };
  },
);

const DEADLINE_MS = 45_000;

const until = async (done: () => boolean, what: string) => {
  const end = Date.now() + DEADLINE_MS;
  while (!done()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

type Handling = { jobId: string; error?: unknown };

// The consumer, the broker and the database are real: only a run through all
// three shows whether a result is committed or delivered again.
describe("a compile result handled while the database connection fails", () => {
  let api: ExplorerApiForTest;
  let proxy: PostgresProxy;
  let admin: Admin;
  let publish: (result: ChicmozMessageBusPayload) => Promise<void>;
  /** Each handling of a result, in order, with the error it rejected with. */
  const handled: Handling[] = [];
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

  const handlingsOf = ({ jobId }: SeededJob) =>
    handled.filter((handling) => handling.jobId === jobId);

  const artifacts = [
    "escrow_contract-Escrow",
    "auth_registry_contract-AuthRegistry",
    "token_contract-Token",
    "price_feed_contract-PriceFeed",
    "handshake_registry_contract-HandshakeRegistry",
    "sponsored_fpc_contract-SponsoredFPC",
    "nft_contract-NFT",
  ];

  /**
   * Publishes a matching success result for a new job, with `during` around
   * its first handling, then a failed result for another job. On one
   * partition a delivery again comes before that one, so once it is handled
   * every delivery of the first has been.
   */
  const deliverAround = async (during: {
    before: () => void | Promise<void>;
    after?: () => void | Promise<void>;
  }): Promise<SeededJob> => {
    const file = artifacts.shift();
    if (!file) {
      throw new Error("no artifact left for a new class");
    }
    const seeded = await seedClass(rawArtifact(file));
    const job = await seedJob(seeded);
    const next = await seedJob(seeded);
    await during.before();
    try {
      await publish(compileResult(job, JSON.stringify(rawArtifact(file))));
      await until(
        () => handlingsOf(job).length > 0,
        "the first handling of the result",
      );
    } finally {
      await during.after?.();
    }
    await publish(
      compileResult(next, "", {
        status: "compilation_failed",
        error: "Compilation failed",
      }),
    );
    await until(
      () => handlingsOf(next).some(({ error }) => error === undefined),
      "the next result",
    );
    return job;
  };

  const expectVerified = async (job: SeededJob) =>
    expect(await readJob(job.jobId)).toMatchObject({
      status: "VERIFIED",
      error: null,
      failureStage: null,
    });

  beforeAll(async () => {
    api = await startExplorerApiForTest({
      postgres: async ({ env }) => {
        proxy = await startPostgresProxy({
          host: env.POSTGRES_IP,
          port: Number(env.POSTGRES_PORT),
        });
        return proxy;
      },
    });
    const { generateL2TopicName } = await import(
      "@chicmoz-pkg/message-registry"
    );
    const { publishMessage, startSubscribe } = await import(
      "../../src/svcs/message-bus/index.js"
    );
    const { compileSourceResultHandler } = await import(
      "../../src/events/received/on-compile-source-result.js"
    );
    const { env } = api.stack;
    admin = new Kafka({
      clientId: `${api.namespace}-admin`,
      brokers: [env.KAFKA_CONNECTION],
      sasl: {
        mechanism: "plain",
        username: env.KAFKA_SASL_USERNAME,
        password: env.KAFKA_SASL_PASSWORD,
      },
      logLevel: logLevel.NOTHING,
    }).admin();
    await admin.connect();
    // One partition: a message delivered again comes before the next one.
    const topic: ChicmozMessageBusTopic = generateL2TopicName(
      "SANDBOX",
      "COMPILE_SOURCE_RESULT_EVENT",
    );
    await admin.createTopics({
      topics: [{ topic, numPartitions: 1 }],
      waitForLeaders: true,
    });
    publish = (result) => publishMessage("COMPILE_SOURCE_RESULT_EVENT", result);
    await startSubscribe({
      groupId: `${api.namespace}-compile-source-result`,
      topic,
      cb: async (message, heartbeat) => {
        const { jobId } = message as { jobId: string };
        try {
          await compileSourceResultHandler.cb(message, heartbeat);
        } catch (error) {
          handled.push({ jobId, error });
          throw error;
        }
        handled.push({ jobId });
      },
    });
  });

  afterEach(async () => {
    faults.next = undefined;
    faults.check = undefined;
    kill.mockClear();
    await proxy.restore();
  });

  afterAll(async () => {
    kill.mockRestore();
    const results = await Promise.allSettled([
      admin?.disconnect(),
      api?.close(),
    ]);
    await proxy?.close();
    const failed = results.flatMap((r) =>
      r.status === "rejected" ? [r.reason as unknown] : [],
    );
    if (failed.length > 0) {
      throw new AggregateError(failed, "teardown failed");
    }
  });

  it.each([
    [
      "refuses connections (ECONNREFUSED)",
      () => proxy.refuse(),
      { code: "ECONNREFUSED" },
    ],
    [
      "leaves connections unanswered (the pool's connection timeout)",
      () => proxy.blackhole(),
      { message: "Connection terminated due to connection timeout" },
    ],
  ])(
    "delivers a result again, and records it, when the database %s while it is handled",
    async (_, outage, expected) => {
      const job = await deliverAround({
        before: outage,
        after: () => proxy.restore(),
      });

      await expectVerified(job);
      expect(handlingsOf(job)[0].error).toMatchObject(expected);
    },
  );

  it("delivers a result again, and records it, when the connection of its first read ends (Connection terminated unexpectedly)", async () => {
    const job = await deliverAround({ before: () => proxy.cutNext() });

    await expectVerified(job);
    expect(handlingsOf(job)[0].error).toMatchObject({
      message: "Connection terminated unexpectedly",
    });
  });

  it("delivers a result again, and records it, when the server ends the session of its first read (57P01)", async () => {
    const { env } = api.stack;
    const locker = new pg.Client({
      host: env.POSTGRES_IP,
      port: Number(env.POSTGRES_PORT),
      user: env.POSTGRES_ADMIN,
      password: env.POSTGRES_PASSWORD,
      database: api.dbName,
    });
    await locker.connect();
    let stopped = false;
    let terminating = Promise.resolve();
    // Kept until cleanup, so a failed probe fails the test, not the run.
    let probeError: unknown;
    try {
      const job = await deliverAround({
        // The handler's first read waits on the lock; its session is ended
        // there, then the lock is released.
        before: async () => {
          await locker.query("BEGIN");
          await locker.query(
            "LOCK TABLE source_verification_jobs IN ACCESS EXCLUSIVE MODE",
          );
          terminating = (async () => {
            for (let ended = false; !ended && !stopped; ) {
              const { rowCount } = await locker.query(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
                [api.dbName],
              );
              ended = (rowCount ?? 0) > 0;
              if (!ended) {
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
            }
            await locker.query("ROLLBACK");
          })().catch((error: unknown) => {
            probeError = error;
          });
        },
        after: async () => {
          stopped = true;
          await terminating;
          if (probeError !== undefined) {
            throw new Error("the lock probe failed", { cause: probeError });
          }
        },
      });

      await expectVerified(job);
      expect(handlingsOf(job)[0].error).toMatchObject({ code: "57P01" });
    } finally {
      await locker.end();
    }
  });

  it("records a fault outside the database as an internal failure, once, and keeps the process up", async () => {
    const job = await deliverAround({
      before: () => {
        faults.next = () => {
          throw new TypeError("synthetic fault");
        };
      },
    });

    expect(await readJob(job.jobId)).toMatchObject({
      status: "FAILED",
      failureStage: "INTERNAL",
      error: "Internal error processing compilation result",
    });
    expect(handlingsOf(job)).toEqual([{ jobId: job.jobId }]);
    expect(kill).not.toHaveBeenCalled();
  });

  it("records a fault in the artifact check as an internal failure, once, when it carries a socket error code", async () => {
    const job = await deliverAround({
      before: () => {
        faults.check = Object.assign(new Error("synthetic check fault"), {
          code: "EPIPE",
        });
      },
    });

    expect(faults.check).toBeUndefined();
    expect(await readJob(job.jobId)).toMatchObject({
      status: "FAILED",
      failureStage: "INTERNAL",
      error: "Internal error processing compilation result",
    });
    expect(handlingsOf(job)).toEqual([{ jobId: job.jobId }]);
  });

  it("delivers a result again when recording a fault outside the database loses its connection", async () => {
    const job = await deliverAround({
      before: () => {
        faults.next = () => {
          proxy.cutNext();
          throw new TypeError("synthetic fault");
        };
      },
    });

    await expectVerified(job);
    expect(handlingsOf(job)[0].error).toMatchObject({
      message: "Connection terminated unexpectedly",
    });
    expect(kill).not.toHaveBeenCalled();
  });
});
