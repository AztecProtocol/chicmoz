import { generateSvc, publishKeyedMessage } from "@chicmoz-pkg/message-bus";
import {
  type CompileSourceResultEvent,
  generateL2TopicName,
} from "@chicmoz-pkg/message-registry";
import {
  INSTANCE_NAME,
  type MicroserviceBaseSvc,
} from "@chicmoz-pkg/microservice-base";
import { L2_NETWORK_ID } from "../../environment.js";
import { logger } from "../../logger.js";

/**
 * Publishes a compile result keyed by its job: all of one job's results reach
 * one partition in the order they were appended, so explorer-api, which keeps
 * a job's first result, handles that one first.
 */
export const publishResult = async (result: CompileSourceResultEvent) => {
  const topic = generateL2TopicName(
    L2_NETWORK_ID,
    "COMPILE_SOURCE_RESULT_EVENT",
  );
  logger.info(`Publishing message to topic ${topic}`);
  await publishKeyedMessage(topic, result.jobId, result);
};

export const messageBusService: MicroserviceBaseSvc = generateSvc(
  INSTANCE_NAME,
  logger,
);
