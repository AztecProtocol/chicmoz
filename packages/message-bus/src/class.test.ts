import { type Logger } from "@chicmoz-pkg/logger-server";
import { BSON } from "bson";
import kafkaJS, {
  type Consumer,
  type ConsumerConfig,
  type KafkaConfig,
  type Producer,
} from "kafkajs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Heartbeat,
  isRefusedForGood,
  type MBOptions,
  MessageBus,
  MessageSerializationError,
} from "./class.js";

const { producer, consumer, newProducer, newConsumer } = vi.hoisted(() => {
  const producer = {
    connect: vi.fn<Producer["connect"]>(() => Promise.resolve()),
    send: vi.fn<Producer["send"]>(),
    disconnect: vi.fn<Producer["disconnect"]>(() => Promise.resolve()),
  };
  const consumer = {
    connect: vi.fn(),
    subscribe: vi.fn(),
    on: vi.fn(),
    run: vi.fn<Consumer["run"]>(),
  };
  return {
    producer,
    consumer,
    newProducer: vi.fn(() => producer),
    newConsumer: vi.fn((_config: ConsumerConfig) => consumer),
  };
});

const newKafka = vi.hoisted(() => vi.fn((_config: KafkaConfig) => undefined));

vi.mock("kafkajs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("kafkajs")>()),
  Kafka: class {
    producer = newProducer;
    consumer = newConsumer;
    constructor(config: KafkaConfig) {
      newKafka(config);
    }
  },
}));

const newMessageBus = (options: Partial<MBOptions> = {}) =>
  new MessageBus({
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as Logger,
    clientId: "test",
    connection: "localhost:9092",
    saslConfig: { mechanism: "plain", username: "user", password: "pass" },
    ...options,
  });

describe("MessageBus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("publishKeyed sends one batch with the key on every message; publish sets none", async () => {
    const mb = newMessageBus();

    await mb.publishKeyed("topic", "TESTNET", { n: 1 }, { n: 2 });
    await mb.publish("topic", { n: 3 });

    const sent = producer.send.mock.calls.map(([{ topic, messages }]) => ({
      topic,
      messages: messages.map(({ key, value }) => ({
        key,
        data: BSON.deserialize(value as Buffer).data as unknown,
      })),
    }));
    expect(sent).toEqual([
      {
        topic: "topic",
        messages: [
          { key: "TESTNET", data: { n: 1 } },
          { key: "TESTNET", data: { n: 2 } },
        ],
      },
      { topic: "topic", messages: [{ key: undefined, data: { n: 3 } }] },
    ]);
  });

  it("reconnects the producer on the next publish after a failed connect", async () => {
    const mb = newMessageBus();
    const down = new Error("broker down");
    producer.connect.mockRejectedValueOnce(down);

    await expect(mb.publish("topic", { n: 1 })).rejects.toBe(down);
    await mb.publish("topic", { n: 2 });

    expect(newProducer).toHaveBeenCalledTimes(1);
    expect(producer.connect).toHaveBeenCalledTimes(2);
    expect(producer.send).toHaveBeenCalledTimes(1);
  });

  // Catches a serialization failure that a caller cannot tell from a broker
  // failure, which a later attempt may clear.
  it("rejects a message BSON cannot serialize with a MessageSerializationError and sends nothing", async () => {
    const mb = newMessageBus();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const error: unknown = await mb
      .publish("topic", circular)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MessageSerializationError);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(producer.send).not.toHaveBeenCalled();
  });

  it("tells a publish the same message can never pass from one a later attempt may clear", async () => {
    const mb = newMessageBus();
    const refusedForGood = async (message: object, sendError?: Error) => {
      if (sendError) {
        producer.send.mockRejectedValueOnce(sendError);
      }
      const error: unknown = await mb
        .publish("topic", message)
        .catch((e: unknown) => e);
      return isRefusedForGood(error);
    };
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    // What KafkaJS rejects with when the broker refuses a message's size.
    const sizeRefusal = (type: string, code: number) =>
      new kafkaJS.KafkaJSProtocolError(
        Object.assign(new Error("larger than the broker accepts"), {
          type,
          code,
          retriable: false,
        }),
      );
    const listRefusal = sizeRefusal("RECORD_LIST_TOO_LARGE", 18);

    expect([
      await refusedForGood(circular),
      await refusedForGood({ n: 1 }, sizeRefusal("MESSAGE_TOO_LARGE", 10)),
      // As KafkaJS's retrier passes it on when the cluster had disconnected.
      await refusedForGood(
        { n: 2 },
        Object.assign(new kafkaJS.KafkaJSNonRetriableError(listRefusal), {
          cause: listRefusal,
        }),
      ),
      await refusedForGood(
        { n: 3 },
        new kafkaJS.KafkaJSNumberOfRetriesExceeded(
          new Error("Request timed out"),
          {
            retryCount: 5,
            retryTime: 9_300,
          },
        ),
      ),
      await refusedForGood(
        { n: 4 },
        new kafkaJS.KafkaJSConnectionError("ECONNREFUSED"),
      ),
    ]).toEqual([true, true, true, false, false]);
  });

  it("sends nothing once disconnect starts during the producer's connect", async () => {
    const mb = newMessageBus();
    let connected!: () => void;
    producer.connect.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        connected = resolve;
      }),
    );

    const publishing = mb.publish("topic", { n: 1 });
    const disconnecting = mb.disconnect();
    connected();

    await expect(publishing).rejects.toThrow("already shutdown");
    await disconnecting;
    expect(producer.send).not.toHaveBeenCalled();
    expect(producer.disconnect).toHaveBeenCalledTimes(1);
  });

  it("turns off KafkaJS's own consumer restart, so a crash leaves one consumer", async () => {
    const mb = newMessageBus();
    await mb.subscribe("group", "topic", vi.fn());

    const restart = newConsumer.mock.calls[0]?.[0].retry?.restartOnFailure;
    await expect(restart?.(new Error("crash"))).resolves.toBe(false);
  });

  // The default export is not mocked: KafkaJS's own logger builds the records,
  // and would drop those below the level the bus configures.
  it("logs each KafkaJS record at its own level, whatever fields it carries", () => {
    // KafkaJS puts this variable above the level a client is given.
    vi.stubEnv("KAFKAJS_LOG_LEVEL", undefined);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    newMessageBus({ logger: logger as unknown as Logger });
    const [[config]] = newKafka.mock.calls;
    const kafkaLogger = new kafkaJS.Kafka(config).logger();
    vi.unstubAllEnvs();

    kafkaLogger.error("Connection timeout");
    kafkaLogger.error("Failed to send messages", { retryCount: 1 });
    kafkaLogger.error("Crash", { stack: "KafkaJSError: no broker" });
    kafkaLogger.warn("Response without match");
    kafkaLogger.warn("Re-joining", { error: "The group is rebalancing" });
    kafkaLogger.info("Starting");

    expect(logger.error.mock.calls).toEqual([
      ["Kafka[ERROR]: Connection timeout"],
      ["Kafka: Failed to send messages (retrying 1...)"],
      ["Kafka: KafkaJSError: no broker"],
    ]);
    expect(logger.warn.mock.calls).toEqual([
      ["Kafka[WARN]: Response without match"],
      ["Kafka: The group is rebalancing (message: Re-joining)"],
    ]);
    expect(logger.info.mock.calls).toEqual([["Kafka[INFO]: Starting"]]);
  });

  it("gives consumers the session timeout it was given, and KafkaJS's default otherwise", async () => {
    await newMessageBus({ sessionTimeout: 10_000 }).subscribe(
      "a",
      "topic",
      vi.fn(),
    );
    await newMessageBus().subscribe("b", "topic", vi.fn());

    const [[configured], [unset]] = newConsumer.mock.calls;
    expect(configured).toMatchObject({ groupId: "a", sessionTimeout: 10_000 });
    expect(unset).not.toHaveProperty("sessionTimeout");
  });

  it("passes the handler its message's heartbeat and fails the message when it rejects", async () => {
    const mb = newMessageBus();
    const rebalancing = new Error("The group is rebalancing");
    let handling = false;
    const heartbeat = vi.fn<Heartbeat>(() =>
      handling ? Promise.reject(rebalancing) : Promise.resolve(),
    );
    const handler = vi.fn(async (_event: object, hb: Heartbeat) => {
      handling = true;
      await hb();
    });
    await mb.subscribe("group", "topic", handler);
    await mb.runConsumer("group");
    const eachMessage = consumer.run.mock.calls[0]?.[0]?.eachMessage;

    await expect(
      eachMessage!({
        topic: "topic",
        partition: 0,
        message: {
          key: null,
          value: Buffer.from(BSON.serialize({ data: { n: 1 } })),
          timestamp: "0",
          attributes: 0,
          offset: "0",
          headers: {},
        },
        heartbeat,
        pause: vi.fn(),
      }),
    ).rejects.toBe(rebalancing);
    expect(handler).toHaveBeenCalledWith({ n: 1 }, heartbeat);
  });
});
