import { type EventHandler } from "@chicmoz-pkg/message-bus";
import {
  generateL1TopicName,
  getConsumerGroupId,
} from "@chicmoz-pkg/message-registry";
import {
  L1L2ValidatorStatus,
  ethAddressSchema,
  getL1NetworkId,
  l1L2ValidatorStatusSchema,
} from "@chicmoz-pkg/types";
import { z } from "zod";
import { SERVICE_NAME } from "../../constants.js";
import { L2_NETWORK_ID } from "../../environment.js";
import { logger } from "../../logger.js";
import { l1 } from "../../svcs/database/controllers/index.js";
import {
  MAX_FRAME_LEAD_MS,
  l1HeightSchema,
  timeSchema,
  uint256StringSchema,
} from "./l1-validator-bounds.js";

const frameSchema = z.object({
  rollupAddress: ethAddressSchema,
  attester: ethAddressSchema,
  observedAt: timeSchema,
  l1BlockNumber: l1HeightSchema,
  status: l1L2ValidatorStatusSchema,
  effectiveBalance: uint256StringSchema,
  withdrawer: ethAddressSchema,
  exit: z
    .object({
      amount: uint256StringSchema,
      exitableAt: timeSchema,
      recipientOrWithdrawer: ethAddressSchema,
      isRecipient: z.boolean(),
    })
    .nullable(),
});

type Frame = z.infer<typeof frameSchema>;

/** The read a frame states, or why it is refused. */
const toRead = (frame: Frame): l1.ValidatorL1Read | string => {
  const { status, exit } = frame;
  // The contract derives the status from the exit.
  const exits =
    status === L1L2ValidatorStatus.ZOMBIE ||
    status === L1L2ValidatorStatus.EXITING;
  if ((exit !== null) !== exits) {
    return `status ${status} ${exits ? "without" : "with"} an exit`;
  }
  if (
    exit !== null &&
    exit.isRecipient !== (status === L1L2ValidatorStatus.EXITING)
  ) {
    return `status ${status} with an exit whose recipient is ${exit.isRecipient ? "" : "not "}set`;
  }
  return {
    ...frame,
    effectiveBalance: BigInt(frame.effectiveBalance),
    exit: exit && { ...exit, amount: BigInt(exit.amount) },
  };
};

// A refused frame returns, so its offset commits instead of the frame coming
// back forever; a failed write throws, so the frame is delivered again.
const onL1ValidatorUpdate = async (event: unknown) => {
  const frame = frameSchema.safeParse(event);
  if (!frame.success) {
    const [first] = frame.error.issues;
    logger.error(
      `L1 validator update refused: ${frame.error.issues.length} issue(s), first at ${first?.path.join(".")}: ${first?.message}`,
    );
    return;
  }
  const read = toRead(frame.data);
  if (typeof read === "string") {
    logger.error(
      `L1 validator update of ${frame.data.attester} refused: ${read}`,
    );
    return;
  }
  const lead = read.observedAt - Date.now();
  if (lead > MAX_FRAME_LEAD_MS) {
    logger.error(
      `L1 validator update of ${read.attester} refused: dated ${new Date(read.observedAt).toISOString()}, ${Math.round(lead / 60_000)} min ahead of this clock (limit ${MAX_FRAME_LEAD_MS / 60_000})`,
    );
    return;
  }
  await l1.storeValidatorL1Read(read);
};

export const l1ValidatorUpdateHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "l1ValidatorUpdateHandler",
  }),
  topic: generateL1TopicName(
    L2_NETWORK_ID,
    getL1NetworkId(L2_NETWORK_ID),
    "L1_VALIDATOR_UPDATE_EVENT",
  ),
  cb: onL1ValidatorUpdate,
};
