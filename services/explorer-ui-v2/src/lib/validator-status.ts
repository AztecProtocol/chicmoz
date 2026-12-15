import { L1L2ValidatorStatus } from "@chicmoz-pkg/types";

/** Pill class and list filter for a validator status. */
export type ValidatorStatusKey =
  | "validating"
  | "left"
  | "registered"
  | "living"
  | "pending";

/**
 * Display bucket for a validator's status enum. The roll call reads only the
 * active set, so its EXITING means "no longer listed", not an exit on L1.
 */
export const validatorStatusToDisplay = (
  status: L1L2ValidatorStatus | number | undefined,
): ValidatorStatusKey => {
  switch (status) {
    case L1L2ValidatorStatus.VALIDATING:
      return "validating";
    case L1L2ValidatorStatus.EXITING:
      return "left";
    case L1L2ValidatorStatus.LIVING:
      return "living";
    case L1L2ValidatorStatus.NONE:
      return "registered";
    default:
      return "pending";
  }
};

export const VALIDATOR_STATUS_LABELS: Record<ValidatorStatusKey, string> = {
  validating: "validating",
  left: "left active set",
  registered: "registered",
  living: "living",
  pending: "pending",
};

/** Label for a status as the history route names it ("VALIDATING", …). */
export const validatorStatusNameLabel = (name: string): string => {
  // A numeric enum also maps its values back to names, and inherits Object's keys.
  const status = Object.prototype.hasOwnProperty.call(L1L2ValidatorStatus, name)
    ? L1L2ValidatorStatus[name as keyof typeof L1L2ValidatorStatus]
    : undefined;
  return typeof status === "number"
    ? VALIDATOR_STATUS_LABELS[validatorStatusToDisplay(status)]
    : name.toLowerCase();
};
