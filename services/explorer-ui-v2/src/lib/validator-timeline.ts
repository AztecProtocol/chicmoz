import {
  type ChicmozL1L2ValidatorHistory,
  type ChicmozL1L2ValidatorState,
  type ChicmozL1ValidatorL1Event,
  L1_VALIDATOR_QUEUE_EVENT_NAMES,
  L1_VALIDATOR_STATE_EVENT_NAMES,
} from "@chicmoz-pkg/types";
import { fmtNum, formatStake, toIsoUtc, truncateHashString } from "./utils";
import {
  type ValidatorStatusKey,
  VALIDATOR_STATUS_LABELS,
  shownExit,
  validatorStatusKey,
  validatorStatusNameLabel,
} from "./validator-status";

type L1EventName = ChicmozL1ValidatorL1Event["eventName"];

export type TimelineTone =
  | "green"
  | "red"
  | "yellow"
  | "blue"
  | "muted"
  | "purple"
  | "hollow";

export type ValidatorTimelineItem = {
  /** Unix milliseconds. */
  at: number;
  title: string;
  details: string[];
  tone: TimelineTone;
} & (
  | { source: "rollCall" }
  | { source: "l1Read" }
  | { source: "l1Event"; event: ChicmozL1ValidatorL1Event }
);

export type TokenUnit = { decimals: number; symbol: string };

/** Base units as a decimal string, in whole tokens, exact: "15,000", "2,000.5". */
export const formatTokenExact = (amount: string, decimals: number): string => {
  const raw = BigInt(amount);
  const scale = 10n ** BigInt(decimals);
  const fraction = (raw % scale)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  const whole = (raw / scale).toLocaleString("en-US");
  return fraction ? `${whole}.${fraction}` : whole;
};

const shortAddress = (address: string) => truncateHashString(address, 10, 8);

/**
 * What the event states, never what it caused; a legacy row may have no
 * amount. WithdrawInitiated also fires when an open exit gets its recipient.
 */
export const l1EventTitle = (
  {
    eventName,
    amount,
    counterparty,
  }: Pick<ChicmozL1ValidatorL1Event, "eventName" | "amount" | "counterparty">,
  formatAmount: (amount: string) => string,
  formatAddress: (address: string) => string = shortAddress,
): string => {
  switch (eventName) {
    case "ValidatorQueued":
      return "Queue entry submitted";
    case "FailedDeposit":
      return "Deposit failed";
    case "Deposit":
      return amount ? `Activated · ${formatAmount(amount)}` : "Activated";
    case "Slashed":
      return amount ? `Slashed −${formatAmount(amount)}` : "Slashed";
    case "WithdrawInitiated":
      return counterparty
        ? `Withdrawal initiated · recipient ${formatAddress(counterparty)}`
        : "Withdrawal initiated";
    case "WithdrawInitiatedByAttester":
      return "Exit requested by attester";
    case "WithdrawFinalized":
      return "Withdrawn";
  }
};

const L1_EVENT_TONES: Record<L1EventName, TimelineTone> = {
  ValidatorQueued: "blue",
  FailedDeposit: "muted",
  Deposit: "green",
  Slashed: "red",
  WithdrawInitiated: "yellow",
  WithdrawInitiatedByAttester: "yellow",
  WithdrawFinalized: "purple",
};

const STATE_EVENT_NAMES: readonly string[] = L1_VALIDATOR_STATE_EVENT_NAMES;
const QUEUE_EVENT_NAMES: readonly string[] = L1_VALIDATOR_QUEUE_EVENT_NAMES;

/**
 * The newest event that changes stake or an exit, from a newest-first list;
 * a queue entry changes neither until the queue is processed.
 */
export const newestStateEvent = (
  events: ChicmozL1ValidatorL1Event[],
): ChicmozL1ValidatorL1Event | null =>
  events.find((e) => STATE_EVENT_NAMES.includes(e.eventName)) ?? null;

/** Slashes, the sum of the known amounts, and how many have none (legacy rows). */
export const slashedTotal = (
  events: ChicmozL1ValidatorL1Event[],
): { count: number; amount: bigint; unknown: number } =>
  events
    .filter((e) => e.eventName === "Slashed")
    .reduce(
      (sum, e) => ({
        count: sum.count + 1,
        amount: sum.amount + BigInt(e.amount ?? 0),
        unknown: sum.unknown + (e.amount === undefined ? 1 : 0),
      }),
      { count: 0, amount: 0n, unknown: 0 },
    );

const SUMMARY_NOUNS: Record<L1EventName, [string, string]> = {
  ValidatorQueued: ["queue entry", "queue entries"],
  FailedDeposit: ["failed deposit", "failed deposits"],
  Deposit: ["activated", "activated"],
  Slashed: ["slashed", "slashed"],
  WithdrawInitiated: ["withdrawal initiated", "withdrawals initiated"],
  WithdrawInitiatedByAttester: ["exit requested", "exits requested"],
  WithdrawFinalized: ["withdrawn", "withdrawn"],
};

/**
 * Each kind once, in the order it first happened, from a newest-first list:
 * "queue entry · activated · 2 slashed".
 */
export const l1EventsSummary = (
  events: ChicmozL1ValidatorL1Event[],
): string => {
  const counts = new Map<L1EventName, number>();
  for (const { eventName } of [...events].reverse()) {
    counts.set(eventName, (counts.get(eventName) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, n]) =>
      n > 1 ? `${n} ${SUMMARY_NOUNS[name][1]}` : SUMMARY_NOUNS[name][0],
    )
    .join(" · ");
};

const l1EventItem = (
  event: ChicmozL1ValidatorL1Event,
  { decimals, symbol }: TokenUnit,
): ValidatorTimelineItem => {
  const exact = (amount: string) =>
    `${formatTokenExact(amount, decimals)} ${symbol}`;
  const details: string[] = [];
  const titled = event.eventName === "Deposit" || event.eventName === "Slashed";
  if (event.amount && !titled) {
    details.push(exact(event.amount));
  }
  if (event.counterparty && event.eventName !== "WithdrawInitiated") {
    const role =
      event.eventName === "WithdrawFinalized" ? "recipient" : "withdrawer";
    details.push(`${role} ${shortAddress(event.counterparty)}`);
  }
  if (event.eventName === "ValidatorQueued") {
    details.push("unverified until the queue is processed");
  }
  return {
    source: "l1Event",
    event,
    at: event.l1BlockTimestamp,
    title: l1EventTitle(event, exact),
    details,
    tone: L1_EVENT_TONES[event.eventName],
  };
};

const READ_TONES: Record<ValidatorStatusKey, TimelineTone> = {
  validating: "green",
  exiting: "yellow",
  "exit-pending": "red",
  "not-staked": "muted",
  left: "hollow",
};

/**
 * The L1 read a validator's status is shown from, as one history row at the
 * time it was taken; null when the status has another source. Only the
 * newest read is kept, so earlier reads have no row.
 */
export const l1ReadTimelineItem = (
  validator: ChicmozL1L2ValidatorState,
  { decimals, symbol }: TokenUnit,
): ValidatorTimelineItem | null => {
  const { statusSource, statusAsOf, stake } = validator;
  if (statusSource !== "l1Read" || !statusAsOf) {
    return null;
  }
  const key = validatorStatusKey(validator);
  const exit = shownExit(validator);
  const exact = (amount: bigint) =>
    `${formatTokenExact(String(amount), decimals)} ${symbol}`;
  const details = exit
    ? [
        `exit ${exact(exit.amount)}`,
        `unlocks ${toIsoUtc(exit.exitableAt)}`,
        exit.isRecipient
          ? `recipient ${shortAddress(exit.recipientOrWithdrawer)}`
          : "no recipient named",
      ]
    : key === "validating"
      ? [`stake ${exact(stake)}`]
      : [];
  if (statusAsOf.l1BlockNumber !== undefined) {
    details.push(`read at L1 block ${fmtNum(statusAsOf.l1BlockNumber)}`);
  }
  return {
    source: "l1Read",
    at: statusAsOf.observedAt,
    title: `Status: ${VALIDATOR_STATUS_LABELS[key]}`,
    details,
    tone: READ_TONES[key],
  };
};

// The listener copies the withdrawer into `proposer`, so its rows repeat the withdrawer's.
const SHOWN_FIELDS = ["status", "stake", "withdrawer", "rollupAddress"];
const FIELD_NAMES: Record<string, string> = { rollupAddress: "rollup" };

type Change = { field: string; prev?: string; next: string };

const rollCallItem = (
  at: number,
  changes: Change[],
  first: boolean,
  { decimals }: TokenUnit,
): ValidatorTimelineItem => {
  const value = (field: string, raw: string) => {
    switch (field) {
      case "stake":
        return formatStake(raw, decimals);
      case "status":
        return validatorStatusNameLabel(raw);
      case "withdrawer":
      case "rollupAddress":
        return shortAddress(raw);
      default:
        return raw;
    }
  };
  const describe = ({ field, prev, next }: Change) =>
    `${FIELD_NAMES[field] ?? field} ${
      prev === undefined
        ? value(field, next)
        : `${value(field, prev)} → ${value(field, next)}`
    }`;
  const status = changes.find((c) => c.field === "status");
  const stake = changes.find((c) => c.field === "stake");
  const changed = changes.find((c) => c.prev !== undefined);
  let headline: Change | undefined;
  let title: string;
  if (first && !changed) {
    title =
      status?.next === "VALIDATING"
        ? "First seen in the active set"
        : "First seen by the roll call";
  } else if (status?.prev !== undefined) {
    headline = status;
    title =
      status.next === "EXITING"
        ? "Left the active set"
        : status.next === "VALIDATING"
          ? "Back in the active set"
          : `Status ${value("status", status.prev)} → ${value("status", status.next)}`;
  } else if (stake?.prev !== undefined) {
    headline = stake;
    title = `Stake ${value("stake", stake.prev)} → ${value("stake", stake.next)}`;
  } else {
    // A field first recorded after the first roll call, such as a backfilled column.
    const { field } = changed ?? changes[0];
    const name = FIELD_NAMES[field] ?? field;
    title = `${name.charAt(0).toUpperCase()}${name.slice(1)} ${changed ? "changed" : "recorded"}`;
  }
  return {
    source: "rollCall",
    at,
    title,
    details: [
      ...changes.filter((c) => c !== headline).map(describe),
      "seen by the roll call",
    ],
    tone: "hollow",
  };
};

/**
 * One history, newest first: the validator's L1 staking events, newest first
 * as the API lists them, the changes the roll call saw, each with its
 * previous value, and `read`. History rows sharing a time are one roll call.
 * The sort is stable, so events at one time keep the API's block and log
 * order; a roll call or read at the same time goes above them, a display
 * tie-break.
 */
export const buildValidatorTimeline = (
  history: ChicmozL1L2ValidatorHistory,
  l1Events: ChicmozL1ValidatorL1Event[],
  unit: TokenUnit,
  read: ValidatorTimelineItem | null = null,
): ValidatorTimelineItem[] => {
  const byTime = new Map<number, Map<string, string>>();
  for (const [time, field, next] of history) {
    if (!SHOWN_FIELDS.includes(field)) {
      continue;
    }
    const at = time.getTime();
    const fields = byTime.get(at) ?? new Map<string, string>();
    fields.set(field, next);
    byTime.set(at, fields);
  }
  const current = new Map<string, string>();
  const rollCalls: ValidatorTimelineItem[] = [];
  for (const at of [...byTime.keys()].sort((a, b) => a - b)) {
    const changes: Change[] = [];
    for (const field of SHOWN_FIELDS) {
      const next = byTime.get(at)?.get(field);
      const prev = current.get(field);
      if (next !== undefined && next !== prev) {
        changes.push({ field, prev, next });
        current.set(field, next);
      }
    }
    if (changes.length > 0) {
      rollCalls.push(rollCallItem(at, changes, rollCalls.length === 0, unit));
    }
  }
  const rank = (item: ValidatorTimelineItem) =>
    item.source === "l1Event" ? 1 : 0;
  return [
    ...(read ? [read] : []),
    ...rollCalls,
    ...l1Events.map((event) => l1EventItem(event, unit)),
  ].sort((a, b) => b.at - a.at || rank(a) - rank(b));
};

export type QueueEventRun = {
  source: "queueRun";
  at: number;
  title: string;
  details: string[];
  tone: TimelineTone;
  items: ValidatorTimelineItem[];
};

export type TimelineEntry = ValidatorTimelineItem | QueueEventRun;

const QUEUE_RUN_MIN = 3;

const queueRun = (items: ValidatorTimelineItem[]): QueueEventRun => {
  const submitted = items.filter(
    (i) => i.source === "l1Event" && i.event.eventName === "ValidatorQueued",
  ).length;
  const failed = items.length - submitted;
  const oldest = items[items.length - 1]?.at;
  return {
    source: "queueRun",
    at: items[0]?.at ?? 0,
    title: `${items.length} queue events`,
    details: [
      submitted
        ? `${submitted} ${submitted === 1 ? "entry" : "entries"} submitted`
        : null,
      failed
        ? `${failed} ${failed === 1 ? "deposit" : "deposits"} failed`
        : null,
      `oldest ${toIsoUtc(oldest).slice(0, 10)}`,
    ].filter((detail) => detail !== null),
    tone: "blue",
    items,
  };
};

/**
 * Runs of `QUEUE_RUN_MIN` or more consecutive queue events, from a
 * newest-first timeline, folded into one row each, so a long queue history
 * does not push the events that change stake out of view.
 */
export const foldQueueRuns = (
  items: ValidatorTimelineItem[],
): TimelineEntry[] => {
  const entries: TimelineEntry[] = [];
  let run: ValidatorTimelineItem[] = [];
  const endRun = () => {
    if (run.length >= QUEUE_RUN_MIN) {
      entries.push(queueRun(run));
    } else {
      entries.push(...run);
    }
    run = [];
  };
  for (const item of items) {
    if (
      item.source === "l1Event" &&
      QUEUE_EVENT_NAMES.includes(item.event.eventName)
    ) {
      run.push(item);
    } else {
      endRun();
      entries.push(item);
    }
  }
  endRun();
  return entries;
};
