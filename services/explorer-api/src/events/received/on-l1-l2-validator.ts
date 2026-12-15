import { type EventHandler, type Heartbeat } from "@chicmoz-pkg/message-bus";
import {
  generateL1TopicName,
  getConsumerGroupId,
} from "@chicmoz-pkg/message-registry";
import {
  chicmozL1L2ValidatorSchema,
  ethAddressSchema,
  getL1NetworkId,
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
  validators: z.array(
    chicmozL1L2ValidatorSchema.extend({
      stake: uint256StringSchema,
      firstSeenAt: timeSchema,
      latestSeenChangeAt: timeSchema,
    }),
  ),
  rollupAddress: ethAddressSchema.optional(),
  observedAt: timeSchema.optional(),
  l1BlockNumber: l1HeightSchema.optional(),
});

type Frame = z.infer<typeof frameSchema>;

/**
 * The snapshot a frame states, null for a legacy empty frame (no rollup or
 * time to apply it to), or why the frame is refused.
 */
const toSnapshot = ({
  validators,
  rollupAddress,
  observedAt,
}: Frame): l1.ValidatorSnapshot | null | string => {
  if ((rollupAddress === undefined) !== (observedAt === undefined)) {
    return "rollupAddress and observedAt must come together";
  }
  const scope = rollupAddress ?? validators[0]?.rollupAddress;
  if (scope === undefined) {
    return null;
  }
  if (validators.some((v) => v.rollupAddress !== scope)) {
    return `validators of a rollup other than ${scope}`;
  }
  if (
    new Set(validators.map((v) => v.attester.toLowerCase())).size !==
    validators.length
  ) {
    return "an attester listed twice";
  }
  if (
    observedAt !== undefined &&
    validators.some((v) => v.latestSeenChangeAt !== observedAt)
  ) {
    return "a validator time other than observedAt";
  }
  // A legacy frame stamps each validator when its batch was read.
  let time = observedAt ?? 0;
  for (const { latestSeenChangeAt } of validators) {
    time = Math.max(time, latestSeenChangeAt);
  }
  return {
    rollupAddress: scope,
    observedAt: time,
    validators: validators.map((v) => ({ ...v, stake: BigInt(v.stake) })),
  };
};

// A refused frame returns, so its offset commits instead of the frame coming
// back forever; a failed write throws, so the frame is delivered again.
const onL1L2Validator = async (event: unknown, heartbeat: Heartbeat) => {
  const frame = frameSchema.safeParse(event);
  if (!frame.success) {
    const [first] = frame.error.issues;
    logger.error(
      `L1 validator frame refused: ${frame.error.issues.length} issue(s), first at ${first?.path.join(".")}: ${first?.message}`,
    );
    return;
  }
  const snapshot = toSnapshot(frame.data);
  if (snapshot === null) {
    logger.warn(
      "L1 validator frame skipped: empty, and without the rollup and time to apply it to",
    );
    return;
  }
  if (typeof snapshot === "string") {
    logger.error(`L1 validator frame refused: ${snapshot}`);
    return;
  }
  const lead = snapshot.observedAt - Date.now();
  if (lead > MAX_FRAME_LEAD_MS) {
    logger.error(
      `L1 validator frame of rollup ${snapshot.rollupAddress} refused: dated ${new Date(snapshot.observedAt).toISOString()}, ${Math.round(lead / 60_000)} min ahead of this clock (limit ${MAX_FRAME_LEAD_MS / 60_000})`,
    );
    return;
  }
  await l1.updateValidatorsState(snapshot, heartbeat);
  // Only once the snapshot is fully applied: a read is shown over the roll
  // call's state only when it is at least as new as this marker.
  await l1.recordRollCall({
    rollupAddress: snapshot.rollupAddress,
    observedAt: snapshot.observedAt,
    l1BlockNumber: frame.data.l1BlockNumber ?? null,
  });
};

export const l1L2ValidatorHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "l1L2ValidatorHandler",
  }),
  topic: generateL1TopicName(
    L2_NETWORK_ID,
    getL1NetworkId(L2_NETWORK_ID),
    "L1_L2_VALIDATOR_EVENT",
  ),
  cb: onL1L2Validator,
};
