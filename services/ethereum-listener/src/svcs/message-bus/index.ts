import { AsyncLocalStorage } from "node:async_hooks";
import {
  EventHandler,
  MessageSerializationError,
  generateSvc,
  publishKeyedMessage as pubKeyed,
  publishMessage as pub,
  startSubscribe as sub,
} from "@chicmoz-pkg/message-bus";
import {
  L1_MESSAGES,
  generateL1TopicName,
  type ChicmozMessageBusPayload,
  type L1Topic,
} from "@chicmoz-pkg/message-registry";
import {
  INSTANCE_NAME,
  type MicroserviceBaseSvc,
} from "@chicmoz-pkg/microservice-base";
import { getL1NetworkId } from "@chicmoz-pkg/types";
import { L2_NETWORK_ID } from "../../environment.js";
import { logger } from "../../logger.js";

const l1NetworkId = getL1NetworkId(L2_NETWORK_ID);

/**
 * A message that did not reach the broker, or was refused after shutdown
 * began. The same message may succeed later; a message BSON cannot serialize
 * is not one, and rejects with the bus's MessageSerializationError instead.
 */
export class PublishError extends Error {
  constructor(topic: string, options: { cause: unknown }) {
    const reason =
      options.cause instanceof Error ? options.cause.message : "unknown";
    super(`publish to ${topic} failed: ${reason}`, options);
    this.name = "PublishError";
  }
}

let refusing = false;

/** Every later publish rejects with a PublishError. */
export const refusePublishes = () => {
  refusing = true;
};

/** What a caller that runs its work inside `watchPublishes` is publishing. */
export type PublishWatch = { topic?: string };

const publishWatch = new AsyncLocalStorage<PublishWatch>();

/** Runs `work`, recording in `watch` the topic of each publish it awaits. */
export const watchPublishes = <T>(watch: PublishWatch, work: () => T) =>
  publishWatch.run(watch, work);

const send = async (
  eventType: keyof L1_MESSAGES,
  publish: (topic: L1Topic) => Promise<void>
) => {
  const topic = generateL1TopicName(L2_NETWORK_ID, l1NetworkId, eventType);
  if (refusing) {
    throw new PublishError(topic, {
      cause: new Error("the service is shutting down"),
    });
  }
  logger.info(`Publishing message to topic ${topic}`);
  const watch = publishWatch.getStore();
  if (watch) {
    watch.topic = topic;
  }
  try {
    await publish(topic);
  } catch (error) {
    if (error instanceof MessageSerializationError) {
      throw error;
    }
    throw new PublishError(topic, { cause: error });
  } finally {
    if (watch) {
      watch.topic = undefined;
    }
  }
};

export const publishMessage = (
  eventType: keyof L1_MESSAGES,
  message: ChicmozMessageBusPayload
) => send(eventType, (topic) => pub(topic, message));

/**
 * Publishes under `key`. One key maps to one partition, so messages keep
 * their order only while each send is awaited before the next.
 */
export const publishKeyedMessage = <K extends keyof L1_MESSAGES>(
  eventType: K,
  key: string,
  message: L1_MESSAGES[K]
) => send(eventType, (topic) => pubKeyed(topic, key, message));

export const publishMessageSync = (
  ...args: Parameters<typeof publishMessage>
) => {
  publishMessage(...args).catch((e) => logger.error((e as Error).message));
};

export const startSubscribe = async (eventHandler: EventHandler) => {
  await sub(eventHandler, logger);
};

export const messageBusService: MicroserviceBaseSvc = generateSvc(
  INSTANCE_NAME,
  logger
);
