import { type Stack, attach } from "@chicmoz/test-harness";
import { type Logger } from "@chicmoz-pkg/logger-server";
import { type MessageBus } from "@chicmoz-pkg/message-bus";
import {
  type CompileSourceRequestEvent,
  type CompileSourceResultEvent,
} from "@chicmoz-pkg/message-registry";
import { type MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import { Kafka, logLevel, type Admin } from "kafkajs";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

// KafkaJS's default 3 s heartbeat interval stays about a third of it.
const SESSION_TIMEOUT_MS = 12_000;
// Past the session, short of the 30 s timeout the service sets on each git
// command.
const SLOW_REPOSITORY_MS = 15_000;
const DEADLINE_MS = 60_000;

const until = async (done: () => boolean | Promise<boolean>, what: string) => {
  const end = Date.now() + DEADLINE_MS;
  while (!(await done())) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

const request = (repository: string): CompileSourceRequestEvent => ({
  jobId: randomUUID(),
  contractClassId: `0x${"ab".repeat(32)}`,
  version: 1,
  githubUrl: `https://github.com/example/${repository}`,
});

// git clones from a local server that answers every repository with 404,
// the one named "slow" only after SLOW_REPOSITORY_MS.
const cloneRequests = new Map<string, number>();
const gitServer = createServer((req, res) => {
  const repository = (req.url ?? "").split("/info/refs")[0];
  cloneRequests.set(repository, (cloneRequests.get(repository) ?? 0) + 1);
  const notFound = () => res.writeHead(404).end();
  if (repository.endsWith("/slow")) {
    const answer = setTimeout(notFound, SLOW_REPOSITORY_MS);
    res.once("close", () => clearTimeout(answer));
  } else {
    notFound();
  }
});

describe("compile request consumer on a real broker", () => {
  let stack: Stack;
  let namespace: string;
  let logger: Logger;
  let admin: Admin | undefined;
  let messageBus: MicroserviceBaseSvc | undefined;
  let requestBus: MessageBus | undefined;
  let modules: {
    handlers: typeof import("../../src/svcs/message-bus/handlers.js");
    messageBus: typeof import("../../src/svcs/message-bus/index.js");
    bus: typeof import("@chicmoz-pkg/message-bus");
    registry: typeof import("@chicmoz-pkg/message-registry");
  };

  beforeAll(async () => {
    stack = attach(inject("harnessStack"));
    await new Promise<void>((resolve) =>
      gitServer.listen(0, "127.0.0.1", resolve),
    );
    const { port } = gitServer.address() as AddressInfo;
    namespace = `t${randomBytes(4).toString("hex")}`;
    Object.assign(process.env, stack.env, {
      KAFKA_NAMESPACE: namespace,
      L2_NETWORK_ID: "SANDBOX",
      NODE_ENV: "test",
      // GitHub URLs reach the local server, under no git config of the host's.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${port}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_TERMINAL_PROMPT: "0",
    });

    // These modules read their environment at import.
    const { MicroserviceBaseSvcState, setLogger, setSvcState } = await import(
      "@chicmoz-pkg/microservice-base"
    );
    ({ logger } = await import("../../src/logger.js"));
    setLogger(logger);
    modules = {
      handlers: await import("../../src/svcs/message-bus/handlers.js"),
      messageBus: await import("../../src/svcs/message-bus/index.js"),
      bus: await import("@chicmoz-pkg/message-bus"),
      registry: await import("@chicmoz-pkg/message-registry"),
    };
    messageBus = modules.messageBus.messageBusService;
    setSvcState(messageBus.svcId, MicroserviceBaseSvcState.INITIALIZING);
    await messageBus.init();
    setSvcState(messageBus.svcId, MicroserviceBaseSvcState.UP);

    admin = new Kafka({
      clientId: `${namespace}-admin`,
      brokers: [stack.env.KAFKA_CONNECTION],
      sasl: {
        mechanism: "plain",
        username: stack.env.KAFKA_SASL_USERNAME,
        password: stack.env.KAFKA_SASL_PASSWORD,
      },
      logLevel: logLevel.NOTHING,
    }).admin();
    await admin.connect();
  });

  afterAll(async () => {
    gitServer.closeAllConnections();
    gitServer.close();
    const results = await Promise.allSettled([
      requestBus?.disconnect(),
      messageBus?.shutdown(),
      admin?.disconnect(),
    ]);
    const failed = results.flatMap((r) =>
      r.status === "rejected" ? [r.reason as unknown] : [],
    );
    if (failed.length > 0) {
      throw new AggregateError(failed, "teardown failed");
    }
  });

  it("handles consecutive requests once each when a clone outlasts the session", async () => {
    const kafkaAdmin = admin!;
    const { compileSourceRequestHandler: handler } = modules.handlers;
    const resultTopic = modules.registry.generateL2TopicName(
      "SANDBOX",
      "COMPILE_SOURCE_RESULT_EVENT",
    );
    // One partition keeps the two requests in order.
    await kafkaAdmin.createTopics({
      topics: [handler.topic, resultTopic].map((topic) => ({
        topic,
        numPartitions: 1,
      })),
      waitForLeaders: true,
    });
    const results: CompileSourceResultEvent[] = [];
    await modules.bus.startSubscribe(
      {
        groupId: `${namespace}-results`,
        topic: resultTopic,
        cb: (event) => {
          results.push(event as CompileSourceResultEvent);
          return Promise.resolve();
        },
      },
      logger,
    );
    const slow = request("slow");
    const next = request("next");
    for (const event of [slow, next]) {
      await modules.messageBus.publishMessage(
        "COMPILE_SOURCE_REQUEST_EVENT",
        event,
      );
    }

    // The service's own handler, on a consumer whose session the clone outlasts.
    requestBus = new modules.bus.MessageBus({
      logger,
      clientId: `${namespace}-requests`,
      connection: stack.env.KAFKA_CONNECTION,
      saslConfig: {
        mechanism: "plain",
        username: stack.env.KAFKA_SASL_USERNAME,
        password: stack.env.KAFKA_SASL_PASSWORD,
      },
      sessionTimeout: SESSION_TIMEOUT_MS,
    });
    await requestBus.subscribe(handler.groupId, handler.topic, handler.cb);
    await requestBus.runConsumer(handler.groupId);

    const resultsFor = (jobId: string) =>
      results.filter((result) => result.jobId === jobId).length;
    await until(
      () => resultsFor(next.jobId) > 0 || resultsFor(slow.jobId) > 1,
      "a result for the next request, or a second one for the slow request",
    );
    const handledOnceEach = [
      { jobId: slow.jobId, status: "clone_failed" },
      { jobId: next.jobId, status: "clone_failed" },
    ];
    const outcomes = () =>
      results.map(({ jobId, status }) => ({ jobId, status }));
    expect(outcomes()).toEqual(handledOnceEach);
    await until(async () => {
      const [{ partitions }] = await kafkaAdmin.fetchOffsets({
        groupId: handler.groupId,
        topics: [handler.topic],
      });
      return partitions[0]?.offset === "2";
    }, "both request offsets to be committed");

    // Nothing ran either request again before its offset was committed.
    expect(outcomes()).toEqual(handledOnceEach);
    expect(Object.fromEntries(cloneRequests)).toEqual({
      "/example/slow": 1,
      "/example/next": 1,
    });
  });
});
