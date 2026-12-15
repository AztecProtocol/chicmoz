import {
  type ChicmozL1L2ValidatorObservation,
  type ChicmozL1L2ValidatorState,
  L1L2ValidatorStatus,
} from "@chicmoz-pkg/types";
import { ageStr, durationStr, fmtNum } from "./utils";

/** Pill class and list filter for a validator's displayed state. */
export type ValidatorStatusKey =
  | "validating"
  | "exiting"
  | "exit-pending"
  | "not-staked"
  | "left";

export const VALIDATOR_STATUS_LABELS: Record<ValidatorStatusKey, string> = {
  validating: "validating",
  exiting: "exiting",
  "exit-pending": "exit pending recipient",
  "not-staked": "not staked",
  left: "left active set",
};

/**
 * Display bucket for a status the roll call reported: it reads only the active
 * set, so its EXITING means "no longer listed", not an exit on L1.
 */
const rollCallStatusKey = (status: L1L2ValidatorStatus): ValidatorStatusKey => {
  switch (status) {
    case L1L2ValidatorStatus.VALIDATING:
      return "validating";
    case L1L2ValidatorStatus.ZOMBIE:
      return "exit-pending";
    case L1L2ValidatorStatus.NONE:
      return "not-staked";
    default:
      return "left";
  }
};

type DisplayedFields = Pick<
  ChicmozL1L2ValidatorState,
  "status" | "statusSource" | "exit"
>;

/**
 * The state a served validator is shown in. Only an L1 read states an exit;
 * an API that predates reads sends no `statusSource`, and its status is the
 * roll call's. Free of the clock, so counts, filters and memos are too.
 */
export const validatorStatusKey = ({
  status,
  statusSource,
}: DisplayedFields): ValidatorStatusKey => {
  if (statusSource === "rollCallInferred") {
    return "left";
  }
  return statusSource === "l1Read" && status === L1L2ValidatorStatus.EXITING
    ? "exiting"
    : rollCallStatusKey(status);
};

/**
 * "unlocks in 3d 4h", or "unlock time passed" from `exitableAt` on; never
 * "claimable", since a withdrawal also waits on a Governance delay.
 */
export const unlockText = (exitableAt: number, now: number): string => {
  // A Date holds ±8.64e15 ms; the response schema accepts any safe integer.
  if (Number.isNaN(new Date(exitableAt).getTime())) {
    return "unlock time unavailable";
  }
  return exitableAt <= now
    ? "unlock time passed"
    : `unlocks in ${durationStr(Math.ceil((exitableAt - now) / 1000))}`;
};

/**
 * The exit the pages show: one an L1 read found with status 2 or 3, its
 * recipient set exactly with 3, as the contract derives the status. Any other
 * exit in a response is ignored.
 */
export const shownExit = ({
  status,
  statusSource,
  exit,
}: DisplayedFields): ChicmozL1L2ValidatorState["exit"] =>
  statusSource === "l1Read" &&
  (status === L1L2ValidatorStatus.ZOMBIE ||
    status === L1L2ValidatorStatus.EXITING) &&
  exit?.isRecipient === (status === L1L2ValidatorStatus.EXITING)
    ? exit
    : undefined;

export type ValidatorDisplayState = {
  key: ValidatorStatusKey;
  label: string;
  /** The unlock of the `shownExit`, when there is one. */
  unlock?: string;
};

/** What a served validator is shown as at `now` (Unix ms). */
export const validatorDisplayState = (
  validator: DisplayedFields,
  now: number,
): ValidatorDisplayState => {
  const key = validatorStatusKey(validator);
  const exit = shownExit(validator);
  return {
    key,
    label: VALIDATOR_STATUS_LABELS[key],
    ...(exit ? { unlock: unlockText(exit.exitableAt, now) } : {}),
  };
};

/** "at L1 block 21,745,990 · 12m 4s ago", leaving out what is unknown. */
export const observationText = (
  { observedAt, l1BlockNumber }: ChicmozL1L2ValidatorObservation,
  blockLabel = "L1 block",
): string => {
  const age = ageStr(observedAt);
  return [
    l1BlockNumber === undefined
      ? null
      : `at ${blockLabel} ${fmtNum(l1BlockNumber)}`,
    age === "—" ? null : age,
  ]
    .filter((part) => part !== null)
    .join(" · ");
};

const STATUS_SOURCE_TEXT: Record<
  NonNullable<ChicmozL1L2ValidatorState["statusSource"]>,
  string
> = {
  l1Read: "status from an L1 read",
  rollCall: "seen by the roll call",
  rollCallInferred: "not listed by the roll call",
};

/**
 * Where a validator's status comes from and how fresh; null without a source
 * or an observation (an API that predates reads, or no roll call yet).
 */
export const statusFreshnessText = ({
  statusSource,
  statusAsOf,
}: Pick<ChicmozL1L2ValidatorState, "statusSource" | "statusAsOf">):
  | string
  | null => {
  if (!statusSource || !statusAsOf) {
    return null;
  }
  const when = observationText(
    statusAsOf,
    statusSource === "l1Read" ? "block" : "L1 block",
  );
  return when
    ? `${STATUS_SOURCE_TEXT[statusSource]} ${when}`
    : STATUS_SOURCE_TEXT[statusSource];
};

/** Label for a roll-call status as the history route names it ("VALIDATING", …). */
export const validatorStatusNameLabel = (name: string): string => {
  // A numeric enum also maps its values back to names, and inherits Object's keys.
  const status = Object.prototype.hasOwnProperty.call(L1L2ValidatorStatus, name)
    ? L1L2ValidatorStatus[name as keyof typeof L1L2ValidatorStatus]
    : undefined;
  return typeof status === "number"
    ? VALIDATOR_STATUS_LABELS[rollCallStatusKey(status)]
    : name.toLowerCase();
};
