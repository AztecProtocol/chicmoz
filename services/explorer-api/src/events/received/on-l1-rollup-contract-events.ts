import { EventHandler, type Heartbeat } from "@chicmoz-pkg/message-bus";
import {
  generateL1TopicName,
  getConsumerGroupId,
} from "@chicmoz-pkg/message-registry";
import {
  ChicmozL1GenericContractEvent,
  type ChicmozL1L2BlockProposedMessage,
  type ChicmozL1L2ProofVerifiedMessage,
  chicmozL1L2BlockProposedMessageSchema,
  chicmozL1L2ProofVerifiedMessageSchema,
  getL1NetworkId,
} from "@chicmoz-pkg/types";
import { SERVICE_NAME } from "../../constants.js";
import { L2_NETWORK_ID } from "../../environment.js";
import { logger } from "../../logger.js";
import { bumpChainRevision } from "../../svcs/cache/chain-revision.js";
import { store } from "../../svcs/database/controllers/l1/generic-contract-event/store.js";
import { placeCheckpointOfProposal } from "../../svcs/database/controllers/l2-checkpoint/place.js";
import {
  addL1L2BlockProposed,
  addL1L2ProofVerified,
} from "../../svcs/database/controllers/l2block/add_l1_data.js";

const getLogStr = (
  prefix: string,
  l1BlockNumber: bigint,
  isFinalized: boolean,
  suffix: string,
) => {
  const isFinalizedStr = isFinalized ? "✅" : "💤";
  return `${prefix} l1BlockNumber: ${l1BlockNumber} ${isFinalizedStr} ${suffix}`;
};

// The message's checkpoint number wins over the legacy key; a disagreement
// is logged, never thrown.
const withoutLegacyNumber = <
  T extends { checkpointNumber: bigint; l2BlockNumber?: bigint },
>(
  what: string,
  message: T,
): Omit<T, "l2BlockNumber"> => {
  const { l2BlockNumber, ...rest } = message;
  if (
    l2BlockNumber !== undefined &&
    l2BlockNumber !== message.checkpointNumber
  ) {
    logger.error(
      `${what}: checkpointNumber ${message.checkpointNumber} kept over l2BlockNumber ${l2BlockNumber}`,
    );
  }
  return rest;
};

const onProp = async (
  event: ChicmozL1L2BlockProposedMessage,
  heartbeat: Heartbeat,
) => {
  const proposal = withoutLegacyNumber(
    "L1L2BlockProposed",
    chicmozL1L2BlockProposedMessageSchema.parse(event),
  );
  logger.info(
    getLogStr(
      "🎓",
      proposal.l1BlockNumber,
      proposal.isFinalized,
      `L1L2BlockProposed checkpointNumber: ${proposal.checkpointNumber} archive: ${proposal.archive}`,
    ),
  );
  await addL1L2BlockProposed(proposal);
  // The placement can wait for the chain lock and then fill for seconds.
  await heartbeat();
  // Logged, not rethrown: the row is stored, the next start-up fill places
  // again, and a rethrow would hold back every later L1 event.
  try {
    await placeCheckpointOfProposal(proposal);
  } catch (e) {
    logger.error(
      `CHECKPOINT_PLACEMENT_FAILED for proposal ${proposal.checkpointNumber} (${proposal.archive}): ${(e as Error).message}`,
    );
  }
  // Whether or not the row changed: a replay after a crash between the
  // commit and the bump must still retire the cached reads.
  await bumpChainRevision();
};

export const l1L2BlockProposedHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "l1L2BlockProposedHandler",
  }),
  topic: generateL1TopicName(
    L2_NETWORK_ID,
    getL1NetworkId(L2_NETWORK_ID),
    "L1_L2_BLOCK_PROPOSED_EVENT",
  ),
  cb: onProp as (arg0: unknown, heartbeat: Heartbeat) => Promise<void>,
};

const onVerf = async (event: ChicmozL1L2ProofVerifiedMessage) => {
  const proof = withoutLegacyNumber(
    "L1L2ProofVerified",
    chicmozL1L2ProofVerifiedMessageSchema.parse(event),
  );
  logger.info(
    getLogStr(
      "🎩",
      proof.l1BlockNumber,
      proof.isFinalized,
      `L1L2ProofVerified checkpointNumber: ${proof.checkpointNumber} proverId: ${proof.proverId}`,
    ),
  );
  await addL1L2ProofVerified(proof);
  await bumpChainRevision();
};

export const l1L2ProofVerifiedHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "l1L2ProofVerifiedHandler",
  }),
  topic: generateL1TopicName(
    L2_NETWORK_ID,
    getL1NetworkId(L2_NETWORK_ID),
    "L1_L2_PROOF_VERIFIED_EVENT",
  ),
  cb: onVerf as (arg0: unknown) => Promise<void>,
};

// TODO: move to separate file
const onGeneric = async (event: ChicmozL1GenericContractEvent) => {
  logger.info(
    getLogStr(
      "🍔",
      event.l1BlockNumber,
      event.isFinalized,
      `${event.eventName}(generic) args: [${Object.keys(event.eventArgs ?? {}).join(", ")}]`,
    ),
  );
  await store(event);
};

export const l1GenericContractEventHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "l1GenericContractEventHandler",
  }),
  topic: generateL1TopicName(
    L2_NETWORK_ID,
    getL1NetworkId(L2_NETWORK_ID),
    "L1_GENERIC_CONTRACT_EVENT",
  ),
  cb: onGeneric as (arg0: unknown) => Promise<void>,
};
