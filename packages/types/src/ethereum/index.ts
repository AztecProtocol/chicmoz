import { z } from "zod";
import { ethAddressSchema } from "../general.js";
export * from "./contract-events.js";
export * from "./governance-links.js";
export * from "./governance.js";
export * from "./validator-l1-events.js";

// NOTE: explaination copied from aztec-packages: l1-contracts/src/core/interfaces/IStaking.sol
// None -> Does not exist in our setup
// Validating -> Participating as validator
// Zombie -> Not participating as validator, but have funds in setup,
// 			 hit if slashes and going below the minimum
// Exiting -> In the process of exiting the system
export enum L1L2ValidatorStatus {
  NONE,
  VALIDATING,
  /** @deprecated Status 2 is ZOMBIE: an exit whose recipient is not set yet. */
  LIVING = 2,
  // Declared last, so the reverse map names 2 ZOMBIE.
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  ZOMBIE = 2,
  EXITING,
}

/** Each status once: a schema of the enum itself would list 2 twice. */
export const l1L2ValidatorStatusSchema = z.nativeEnum({
  NONE: L1L2ValidatorStatus.NONE,
  VALIDATING: L1L2ValidatorStatus.VALIDATING,
  ZOMBIE: L1L2ValidatorStatus.ZOMBIE,
  EXITING: L1L2ValidatorStatus.EXITING,
});

const timestampSchema = z.coerce.date();
const keyChangedSchema = z.coerce.string();
const newValueSchema = z.coerce.string();

export const chicmozL1L2ValidatorSchema = z.object({
  rollupAddress: ethAddressSchema,
  attester: ethAddressSchema,
  stake: z.coerce.bigint().nonnegative(), // TODO: this is not Fr but it might as well be. It is a uint256
  withdrawer: ethAddressSchema,
  proposer: ethAddressSchema,
  status: l1L2ValidatorStatusSchema,
  // NOTE: we could use createdAt and updatedAt, but I want to emphasize that this is the first time we saw this validator. It can be way off from the actual creation time (on chain).
  firstSeenAt: z.number().default(() => new Date().getTime()),
  latestSeenChangeAt: z.number().default(() => new Date().getTime()),
});

export type ChicmozL1L2Validator = z.infer<typeof chicmozL1L2ValidatorSchema>;

/**
 * Where a served validator's status comes from: an L1 read of the attester,
 * the roll call of the rollup's active set, or an inference from a roll call
 * that no longer lists it.
 */
export const L1_L2_VALIDATOR_STATUS_SOURCES = [
  "l1Read",
  "rollCall",
  "rollCallInferred",
] as const;

/** When the listener read a finalized L1 block, and which. */
export const chicmozL1L2ValidatorObservationSchema = z.object({
  /** Unix ms, the listener's clock. */
  observedAt: z.number().int().nonnegative(),
  /** Absent for a roll call from a listener that did not send it. */
  l1BlockNumber: z.coerce.bigint().nonnegative().optional(),
});

export type ChicmozL1L2ValidatorObservation = z.infer<
  typeof chicmozL1L2ValidatorObservationSchema
>;

/** An open exit, as of the L1 read. */
export const chicmozL1L2ValidatorExitSchema = z.object({
  amount: z.coerce.bigint().nonnegative(),
  /** Unix ms. */
  exitableAt: z.number().int().nonnegative(),
  /** The recipient when `isRecipient`, else the withdrawer, who must name one. */
  recipientOrWithdrawer: ethAddressSchema,
  isRecipient: z.boolean(),
});

export type ChicmozL1L2ValidatorExit = z.infer<
  typeof chicmozL1L2ValidatorExitSchema
>;

/** A validator as the API serves it: the state it displays, and its source. */
export const chicmozL1L2ValidatorStateSchema =
  chicmozL1L2ValidatorSchema.extend({
    statusSource: z.enum(L1_L2_VALIDATOR_STATUS_SOURCES).optional(),
    statusAsOf: chicmozL1L2ValidatorObservationSchema.optional(),
    exit: chicmozL1L2ValidatorExitSchema.optional(),
  });

export type ChicmozL1L2ValidatorState = z.infer<
  typeof chicmozL1L2ValidatorStateSchema
>;

export const chicmozL1L2ValidatorTotalsSchema = z.object({
  total: z.number().nonnegative(),
  validating: z.number().nonnegative(),
  nonValidating: z.number().nonnegative(),
  statusCounts: z.record(z.string(), z.number().nonnegative()),
  // Stake aggregates are computed server-side so the UI doesn't need to load
  // every validator to render the strip. Optional for backwards-compat with
  // older API responses; current backend always populates them.
  totalStake: z.coerce.bigint().nonnegative().optional(),
  validatingStake: z.coerce.bigint().nonnegative().optional(),
  maxStake: z.coerce.bigint().nonnegative().optional(),
  stakeByStatus: z
    .record(z.string(), z.coerce.bigint().nonnegative())
    .optional(),
  /** The newest roll call of the rollup counted. */
  rollCall: chicmozL1L2ValidatorObservationSchema.optional(),
});

export type ChicmozL1L2ValidatorTotals = z.infer<
  typeof chicmozL1L2ValidatorTotalsSchema
>;

export const chicmozL1L2ValidatorHistoryEntrySchema = z.tuple([
  timestampSchema,
  keyChangedSchema,
  newValueSchema,
]);

export type ChicmozL1L2ValidatorHistoryEntry = z.infer<
  typeof chicmozL1L2ValidatorHistoryEntrySchema
>;

export const chicmozL1L2ValidatorHistorySchema = z.array(
  chicmozL1L2ValidatorHistoryEntrySchema,
);

export type ChicmozL1L2ValidatorHistory = z.infer<
  typeof chicmozL1L2ValidatorHistorySchema
>;
