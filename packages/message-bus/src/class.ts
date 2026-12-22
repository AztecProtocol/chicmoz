// TODO: revise file name and perhaps also set-up?
import { Logger } from "@chicmoz-pkg/logger-server";
import autoBind from "auto-bind";
import { BSON } from "bson";
import kafkaJS, {
  Consumer,
  type EachMessagePayload,
  Kafka,
  KafkaConfig,
  logLevel,
  Message,
  Producer,
  SASLOptions,
} from "kafkajs";

export { SASLOptions } from "kafkajs";

export interface MBOptions {
  logger: Logger;
  clientId: string;
  connection: string;
  saslConfig: SASLOptions;
  ssl?: boolean;
  /** Consumer group session timeout in ms; KafkaJS's 30 s when unset. */
  sessionTimeout?: number;
}

// KafkaJS's heartbeat for the message being handled. A handler that can run
// past the session timeout (30 s by default) calls it while it works, never
// after it returns. After a call rejects, the handler starts no further work
// and rejects, so the message is redelivered; work that completes anyway may
// fulfil it, leaving whether the offset is committed to KafkaJS's heartbeat
// after the handler and to the broker. Only a call that reaches the broker can
// learn of a rebalance: within one heartbeat interval (3 s by default) after a
// successful heartbeat, calls resolve locally, and concurrent calls share the
// request in flight. A resolved call never proves that this member still owns
// the partition. `whileHeartbeating` makes the calls for a handler one of whose
// steps alone can outlast the session.
export type Heartbeat = EachMessagePayload["heartbeat"];

// Between a consumer's crash, or a failed try at replacing it, and the next try.
const RECONNECT_DELAY_MS = 5_000;

type TopicCallback = (event: object, heartbeat: Heartbeat) => Promise<void>;

/**
 * A publish whose message BSON cannot serialize. Unlike every other publish
 * failure it does not depend on the broker: the same message fails again.
 */
export class MessageSerializationError extends Error {
  constructor(topic: string, options: { cause: unknown }) {
    super(`a message for topic ${topic} cannot be serialized`, options);
    this.name = "MessageSerializationError";
  }
}

// The broker refuses these for the message's size; nothing is appended.
const SIZE_REFUSALS = ["MESSAGE_TOO_LARGE", "RECORD_LIST_TOO_LARGE"];

const isSizeRefusal = (error: unknown): boolean =>
  SIZE_REFUSALS.includes(String((error as { type?: unknown } | null)?.type));

/**
 * Whether a publish failed in a way the same message always will: BSON cannot
 * serialize it, or the broker refuses its size. Any other failure may have
 * appended the message, and a later attempt may succeed.
 */
export const isRefusedForGood = (error: unknown): boolean =>
  error instanceof MessageSerializationError ||
  isSizeRefusal(error) ||
  // KafkaJS wraps the refusal when the connection dropped as it came back.
  isSizeRefusal((error as { cause?: unknown } | null)?.cause);

const innermostCause = (error: Error): Error =>
  error.cause instanceof Error ? innermostCause(error.cause) : error;

export type MBConsumer = {
  consumer: Consumer;
  topicCallbacks: Record<string, TopicCallback>;
  /**
   * While KafkaJS joins the group: a disconnect then would not stop it, so it
   * is left to `runConsumer`, which disconnects it once it has joined.
   */
  joining?: boolean;
};

export class MessageBus {
  #client: Kafka;
  #producer: Producer | undefined;
  #producerConnectingPromise: Promise<void> | undefined;
  #consumers: Record<string, MBConsumer | undefined>;
  #reconnects: Record<string, NodeJS.Timeout> = {};
  #shutdown = false;
  #sessionTimeout: number | undefined;
  logger: Logger;

  constructor(options: MBOptions) {
    this.logger = options.logger;
    this.#sessionTimeout = options.sessionTimeout;
    const kafkaConfig: KafkaConfig = {
      clientId: options.clientId,
      brokers: options.connection.split(","),
      sasl: options.saslConfig,
      logCreator: () => {
        return ({ log, label, level }) => {
          const { message, error, stack, retryCount } = log;
          let text: string;
          if (stack) {
            text = `Kafka: ${stack}`;
          } else if (error) {
            text = `Kafka: ${error} (message: ${message})`;
          } else if (retryCount) {
            text = `Kafka: ${message} (retrying ${retryCount}...)`;
          } else {
            text = `Kafka[${label}]: ${message}`;
          }

          // Never inferred from the fields: KafkaJS logs some errors with none of
          // them, and its warning of a routine rebalance carries an `error`.
          if (level === logLevel.ERROR) {
            this.logger.error(text);
          } else if (level === logLevel.WARN) {
            this.logger.warn(text);
          } else {
            this.logger.info(text);
          }
        };
      },
    };
    if (options.ssl) {
      kafkaConfig.ssl = true;
    }

    this.#client = new Kafka(kafkaConfig);
    this.#consumers = {};

    autoBind(this);
  }

  // Reconnects on the errors KafkaJS would restart a consumer on, read from the
  // innermost cause because its retriers wrap what ends them in an error that is
  // never retriable, and on two it marks as final although a later try may pass:
  // a coordinator not found and a lock another request held for too long.
  private shouldCrash(error: Error): boolean {
    const cause = innermostCause(error);
    return !(
      this.isCoordinatorOrRebalanceError(error) ||
      error instanceof kafkaJS.KafkaJSNumberOfRetriesExceeded ||
      cause instanceof kafkaJS.KafkaJSGroupCoordinatorNotFound ||
      cause instanceof kafkaJS.KafkaJSLockTimeout ||
      (cause instanceof kafkaJS.KafkaJSError && cause.retriable)
    );
  }

  private isCoordinatorOrRebalanceError(error: Error): boolean {
    const kafkaErrorMetadata = error as Error & {
      code?: number | string;
      type?: string;
    };
    const kafkaErrorText = [
      error.name,
      error.message,
      kafkaErrorMetadata.type,
      kafkaErrorMetadata.code?.toString(),
    ]
      .filter((value): value is string => value !== undefined)
      .join(" ")
      .toLowerCase();

    return [
      "not the correct coordinator",
      "not_coordinator_for_group",
      "coordinator not available",
      "coordinator_not_available",
      "group coordinator",
      "group is rebalancing",
      "rebalance",
      "rebalance_in_progress",
      "rebalancing",
      "illegal generation",
      "illegal_generation",
      "unknown member id",
      "unknown_member_id",
    ].some((transientConsumerError) =>
      kafkaErrorText.includes(transientConsumerError),
    );
  }

  private async ensureProducerConnected() {
    if (!this.#producerConnectingPromise) {
      // Reused across retries, so `disconnect()` also closes what a failed
      // connect left open.
      this.#producer ??= this.#client.producer();
      this.#producerConnectingPromise = this.#producer
        .connect()
        .catch((e: unknown) => {
          // A failed connect must not stick: the next publish retries it.
          this.#producerConnectingPromise = undefined;
          throw e;
        });
    }
    await this.#producerConnectingPromise;
  }

  private async connectConsumer(groupId: string) {
    const consumer = this.#client.consumer({
      groupId,
      ...(this.#sessionTimeout === undefined
        ? {}
        : { sessionTimeout: this.#sessionTimeout }),
      // The crash handler below is the only restart path: KafkaJS's own restart
      // would keep the crashed consumer running beside its replacement, two
      // members of one group in one process.
      retry: { restartOnFailure: () => Promise.resolve(false) },
    });
    const mbConsumer: MBConsumer = { consumer, topicCallbacks: {} };
    this.#consumers[groupId] = mbConsumer;
    consumer.on("consumer.crash", ({ payload }) => {
      void this.recoverConsumer(
        groupId,
        mbConsumer.topicCallbacks,
        payload.error,
      );
    });
    await this.startStep(consumer, () => consumer.connect());
  }

  // Runs one step of a consumer's start. A step under way when `disconnect()`
  // comes may connect again after it, so it closes up behind itself.
  private async startStep(consumer: Consumer, step: () => Promise<void>) {
    this.throwIfShutdown();
    try {
      await step();
    } finally {
      if (this.#shutdown) {
        await consumer.disconnect().catch(() => undefined);
      }
    }
  }

  async publish<T>(topic: string, ...messages: T[]) {
    await this.produce(topic, messages);
  }

  // Messages with one key share a partition while the topic's partition count
  // holds. They keep their first-append order only for one writer that awaits
  // each call before the next (a retried send can overtake a concurrent one),
  // and a lost acknowledgement resends the batch, so consumers must tolerate
  // duplicates.
  async publishKeyed<T>(topic: string, key: string, ...messages: T[]) {
    await this.produce(topic, messages, key);
  }

  private throwIfShutdown() {
    if (this.#shutdown) {
      throw new Error("MessageBus is already shutdown");
    }
  }

  private async produce<T>(topic: string, messages: T[], key?: string) {
    this.throwIfShutdown();
    await this.ensureProducerConnected();
    // `disconnect()` may have started while the connect was in flight.
    this.throwIfShutdown();

    let kafkaMessages: Message[];
    try {
      kafkaMessages = messages.map((m) => ({
        key,
        value: Buffer.from(BSON.serialize({ data: m })),
      }));
    } catch (error) {
      throw new MessageSerializationError(topic, { cause: error });
    }

    await this.#producer!.send({ topic, messages: kafkaMessages });
  }

  async subscribe<T>(
    groupId: string,
    topic: string,
    cb:
      | ((event: T, heartbeat: Heartbeat) => Promise<void>)
      | ((event: T, heartbeat: Heartbeat) => void),
  ) {
    this.logger.info(`Kafka (sub): connecting to consumer group ${groupId}`);
    if (!this.#consumers[groupId]) {
      await this.connectConsumer(groupId);
    }

    this.logger.info(`Kafka (sub): subscribing to topic ${topic}`);
    const { consumer } = this.#consumers[groupId]!;
    await this.startStep(consumer, () =>
      consumer.subscribe({ topic, fromBeginning: true }),
    );
    this.#consumers[groupId]!.topicCallbacks = {
      ...this.#consumers[groupId]?.topicCallbacks,
      [topic]: cb as unknown as TopicCallback,
    };
  }

  // After a crash or a failed replacement: ends the process on an error that
  // cannot heal, otherwise replaces the consumer, for as long as that takes.
  private async recoverConsumer(
    groupId: string,
    topicCallbacks: MBConsumer["topicCallbacks"],
    error: Error,
  ) {
    const { consumer } = this.#consumers[groupId]!;
    // KafkaJS logs a failed disconnect; what follows does not depend on it.
    await consumer.disconnect().catch(() => undefined);
    if (this.#shutdown) {
      return;
    }
    if (this.shouldCrash(error)) {
      this.logger.error(
        `FATAL: not recoverable error: ${JSON.stringify(error)}`,
      );
      process.exitCode = 1;
      process.kill(process.pid, "SIGTERM");
      return;
    }
    this.logger.warn(
      `Kafka (sub): reconnecting consumer group ${groupId} in ${RECONNECT_DELAY_MS} ms: ${error.message}`,
    );
    this.#reconnects[groupId] = setTimeout(
      () => void this.replaceConsumer(groupId, topicCallbacks),
      RECONNECT_DELAY_MS,
    );
  }

  private async replaceConsumer(
    groupId: string,
    topicCallbacks: MBConsumer["topicCallbacks"],
  ) {
    try {
      await this.connectConsumer(groupId);
      for (const [topic, cb] of Object.entries(topicCallbacks)) {
        await this.subscribe(groupId, topic, cb);
      }
      await this.runConsumer(groupId);
    } catch (e) {
      await this.recoverConsumer(groupId, topicCallbacks, e as Error);
    }
  }

  async runConsumer(groupId: string) {
    const mbConsumer = this.#consumers[groupId];
    if (!mbConsumer) {
      throw new Error(`No consumer exists with groupId: ${groupId}`);
    }
    await this.startStep(mbConsumer.consumer, async () => {
      mbConsumer.joining = true;
      try {
        await this.startConsumer(groupId, mbConsumer.consumer);
      } finally {
        mbConsumer.joining = false;
      }
    });
  }

  private async startConsumer(groupId: string, consumer: Consumer) {
    await consumer.run({
      // TODO: https://kafka.js.org/docs/consuming; probably need to look into manually committing instead in future
      eachMessage: async ({ topic, message, heartbeat }) => {
        // Yield the event loop between messages so that other consumers sharing
        // this Node.js process get a chance to fetch and process their messages.
        // Without this, a consumer with a large backlog (e.g. catchup) can
        // starve other consumers (e.g. tip-of-chain block handler) by
        // monopolizing the event loop with back-to-back await chains.
        await new Promise((resolve) => setTimeout(resolve, 0));

        const messageValue = message.value!;
        const valueAsUint8Array =
          messageValue instanceof Buffer
            ? new Uint8Array(messageValue)
            : typeof messageValue === "string"
              ? new TextEncoder().encode(messageValue)
              : new Uint8Array(0);
        // A message that cannot be deserialized is a poison pill: retrying
        // it can never succeed, so log it and move on rather than
        // crash-looping the whole partition.
        let data: object;
        try {
          const deserializedObj = BSON.deserialize(valueAsUint8Array);
          if (typeof deserializedObj?.data !== "object") {
            throw new Error(
              `Deserialized message does not contain a valid data object`,
            );
          }
          data = deserializedObj.data as object;
        } catch (e) {
          this.logger.error(
            `Skipping undeserializable message on topic ${topic}: ${
              e instanceof Error ? e.stack : String(e)
            }`,
          );
          return;
        }
        const cb = this.#consumers[groupId]?.topicCallbacks[topic];
        if (cb) {
          await heartbeat();
          try {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
            await cb(data, heartbeat);
          } catch (e) {
            // Rethrow so kafkajs does NOT resolve this offset. Swallowing
            // here acknowledged messages whose handler (typically a database
            // write) had failed, silently losing the event; rethrowing makes
            // kafkajs redeliver it, giving at-least-once semantics. Handlers
            // are id-keyed upserts, so redelivery is safe.
            if (e instanceof Error) {
              this.logger.error(
                `Provided callback for topic ${topic} failed (message will be redelivered): ${e.stack}`,
              );
            } else {
              this.logger.warn(
                // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                `Provided callback for topic ${topic} failed with non-Error (message will be redelivered): ${e}`,
              );
            }
            throw e;
          }
        }
      },
    });
  }

  async disconnect() {
    this.#shutdown = true;
    Object.values(this.#reconnects).forEach(clearTimeout);
    await this.#producer?.disconnect();
    for (const mbConsumer of Object.values(this.#consumers)) {
      if (!mbConsumer?.joining) {
        await mbConsumer?.consumer.disconnect();
      }
    }
  }
}
