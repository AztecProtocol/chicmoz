import { z } from "zod";
import { ethAddressSchema } from "../general.js";

/** Rollup staking events that change a validator's stake or exit. */
export const L1_VALIDATOR_STATE_EVENT_NAMES = [
  "Deposit",
  "Slashed",
  "WithdrawInitiated",
  "WithdrawInitiatedByAttester",
  "WithdrawFinalized",
] as const;

/** Rollup entry-queue events: an entry queued, or refunded because the flush could not activate it. */
export const L1_VALIDATOR_QUEUE_EVENT_NAMES = [
  "ValidatorQueued",
  "FailedDeposit",
] as const;

/** Newest state-changing events listed per validator. */
export const L1_VALIDATOR_STATE_EVENTS_MAX = 200;
/** Newest queue events listed per validator, capped apart from the state-changing ones. */
export const L1_VALIDATOR_QUEUE_EVENTS_MAX = 50;
/** Attesters one latest-event request may name. */
export const L1_VALIDATOR_LATEST_EVENTS_ATTESTERS_MAX = 50;

export const chicmozL1ValidatorL1EventSchema = z.object({
  eventName: z.enum([
    ...L1_VALIDATOR_STATE_EVENT_NAMES,
    ...L1_VALIDATOR_QUEUE_EVENT_NAMES,
  ]),
  l1BlockNumber: z.coerce.bigint().nonnegative(),
  /** Unix milliseconds. */
  l1BlockTimestamp: z.number().int().nonnegative(),
  /** Null when the stored value is not a 32-byte hex hash. */
  l1TransactionHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .nullable(),
  l1LogIndex: z.number().int().nonnegative().nullable(),
  /** The rollup that emitted it, lowercase. */
  l1ContractAddress: ethAddressSchema,
  isFinalized: z.boolean(),
  /** Base units in decimal; omitted unless stored as a decimal string below 10^77. */
  amount: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,76})$/)
    .optional(),
  /** The recipient for WithdrawInitiated and WithdrawFinalized, else the withdrawer; omitted when absent or not an address. */
  counterparty: ethAddressSchema.optional(),
});

export type ChicmozL1ValidatorL1Event = z.infer<
  typeof chicmozL1ValidatorL1EventSchema
>;

export const chicmozL1ValidatorL1EventsSchema = z.object({
  /** Newest first. */
  events: z.array(chicmozL1ValidatorL1EventSchema),
  /** Whether older events of each kind exist beyond its cap. */
  truncated: z.object({ state: z.boolean(), queue: z.boolean() }),
});

export type ChicmozL1ValidatorL1Events = z.infer<
  typeof chicmozL1ValidatorL1EventsSchema
>;

export const chicmozL1ValidatorLatestL1EventSchema =
  chicmozL1ValidatorL1EventSchema.extend({
    eventName: z.enum(L1_VALIDATOR_STATE_EVENT_NAMES),
    /** Lowercase. */
    attester: ethAddressSchema,
  });

export type ChicmozL1ValidatorLatestL1Event = z.infer<
  typeof chicmozL1ValidatorLatestL1EventSchema
>;
