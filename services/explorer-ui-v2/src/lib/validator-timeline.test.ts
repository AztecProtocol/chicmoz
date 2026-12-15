import {
  type ChicmozL1ValidatorL1Event,
  L1L2ValidatorStatus,
} from "@chicmoz-pkg/types";
import { describe, expect, it } from "vitest";
import { ageStr } from "./utils";
import {
  buildValidatorTimeline,
  foldQueueRuns,
  l1EventTitle,
  l1ReadTimelineItem,
} from "./validator-timeline";

const UNIT = { decimals: 18, symbol: "STK" };
const tokens = (n: number) => `${BigInt(Math.round(n * 1000)) * 10n ** 15n}`;
const t = (day: number, hour = 0) => Date.UTC(2026, 10, day, hour);
const WITHDRAWER = "0x2062057D27a51c83a22493D57e2F27be2e706d24";
const RECIPIENT = "0x4539bcfC22dc4EeFAd668a129B6a65C8bF66978d";
const ROLLUP = "0x2c5b7f0e9a41d36c8be70d1f4a9e2b63c80d57ae";
const NEXT_ROLLUP = "0x7b2d35872AE865a8D8271724e25A7B9E47f8659c";

const event = (
  eventName: ChicmozL1ValidatorL1Event["eventName"],
  at: number,
  rest: Partial<ChicmozL1ValidatorL1Event> = {},
): ChicmozL1ValidatorL1Event => ({
  eventName,
  l1BlockNumber: BigInt(Math.floor(at / 12_000)),
  l1BlockTimestamp: at,
  l1TransactionHash: `0x${"ab".repeat(32)}`,
  l1LogIndex: 0,
  l1ContractAddress: ROLLUP,
  isFinalized: true,
  ...rest,
});

describe("buildValidatorTimeline", () => {
  // The history route gives each change's new value only, as
  // [time, field, value]; reading it as [time, old, new] put the field name
  // where the old value goes. Only the merge here can restore the old values.
  it("merges both sources newest first, each roll call with its previous values", () => {
    const history: [Date, string, string][] = [
      [new Date(t(20)), "rollupAddress", NEXT_ROLLUP],
      [new Date(t(13, 9)), "stake", "0"],
      [new Date(t(13, 9)), "status", "EXITING"],
      [new Date(t(11, 4)), "stake", tokens(190_000)],
      [new Date(t(11, 4)), "proposer", WITHDRAWER],
      [new Date(t(9, 19)), "status", "VALIDATING"],
      [new Date(t(9, 19)), "stake", tokens(200_000)],
      [new Date(t(9, 19)), "withdrawer", WITHDRAWER],
      [new Date(t(9, 19)), "proposer", WITHDRAWER],
      [new Date(t(9, 19)), "rollupAddress", ROLLUP],
    ];
    const events = [
      event("WithdrawFinalized", t(25), {
        amount: tokens(175_000.5),
        counterparty: RECIPIENT,
      }),
      event("WithdrawInitiated", t(14), { counterparty: RECIPIENT }),
      event("WithdrawInitiatedByAttester", t(13, 9), {
        amount: tokens(175_000),
        counterparty: WITHDRAWER,
      }),
      event("Slashed", t(13, 8), { amount: tokens(15_000) }),
      // A legacy row: its amount was stored as a number, so it has none.
      event("Slashed", t(11, 3)),
      event("Deposit", t(9, 18), {
        amount: tokens(200_000),
        counterparty: WITHDRAWER,
      }),
      event("FailedDeposit", t(5), { counterparty: WITHDRAWER }),
      event("ValidatorQueued", t(2), { counterparty: WITHDRAWER }),
    ];

    const read = l1ReadTimelineItem(
      {
        rollupAddress: ROLLUP,
        attester: WITHDRAWER,
        stake: 0n,
        withdrawer: WITHDRAWER,
        proposer: WITHDRAWER,
        status: L1L2ValidatorStatus.EXITING,
        firstSeenAt: t(9, 19),
        latestSeenChangeAt: t(20),
        statusSource: "l1Read",
        // At the WithdrawInitiated's own time: the read lists above it.
        statusAsOf: { observedAt: t(14), l1BlockNumber: 21_745_990n },
        exit: {
          amount: BigInt(tokens(175_000)),
          exitableAt: t(17, 8),
          recipientOrWithdrawer: RECIPIENT,
          isRecipient: true,
        },
      },
      UNIT,
    );
    expect(read?.at).toBe(t(14));
    const rows = buildValidatorTimeline(history, events, UNIT, read).map(
      ({ source, title, details, tone }) => [source, title, details, tone],
    );

    expect(rows).toEqual([
      [
        "l1Event",
        "Withdrawn",
        ["175,000.5 STK", "recipient 0x4539bcfC…bF66978d"],
        "purple",
      ],
      [
        "rollCall",
        "Rollup changed",
        [
          "rollup 0x2c5b7f0e…c80d57ae → 0x7b2d3587…47f8659c",
          "seen by the roll call",
        ],
        "hollow",
      ],
      [
        "l1Read",
        "Status: exiting",
        [
          "exit 175,000 STK",
          "unlocks 2026-11-17 08:00:00 UTC",
          "recipient 0x4539bcfC…bF66978d",
          "read at L1 block 21,745,990",
        ],
        "yellow",
      ],
      [
        "l1Event",
        "Withdrawal initiated · recipient 0x4539bcfC…bF66978d",
        [],
        "yellow",
      ],
      [
        "rollCall",
        "Left the active set",
        ["stake 190k → 0", "seen by the roll call"],
        "hollow",
      ],
      [
        "l1Event",
        "Exit requested by attester",
        ["175,000 STK", "withdrawer 0x2062057D…2e706d24"],
        "yellow",
      ],
      ["l1Event", "Slashed −15,000 STK", [], "red"],
      ["rollCall", "Stake 200k → 190k", ["seen by the roll call"], "hollow"],
      ["l1Event", "Slashed", [], "red"],
      [
        "rollCall",
        "First seen in the active set",
        [
          "status validating",
          "stake 200k",
          "withdrawer 0x2062057D…2e706d24",
          "rollup 0x2c5b7f0e…c80d57ae",
          "seen by the roll call",
        ],
        "hollow",
      ],
      [
        "l1Event",
        "Activated · 200,000 STK",
        ["withdrawer 0x2062057D…2e706d24"],
        "green",
      ],
      [
        "l1Event",
        "Deposit failed",
        ["withdrawer 0x2062057D…2e706d24"],
        "muted",
      ],
      [
        "l1Event",
        "Queue entry submitted",
        [
          "withdrawer 0x2062057D…2e706d24",
          "unverified until the queue is processed",
        ],
        "blue",
      ],
    ]);
  });

  it("names no recipient a withdrawal does not carry", () => {
    expect(l1EventTitle(event("WithdrawInitiated", t(14)), String)).toBe(
      "Withdrawal initiated",
    );
  });

  // A column backfilled after the first roll call must not read as a second first sighting.
  it("calls only the first roll call a first sighting", () => {
    const rows = buildValidatorTimeline(
      [
        [new Date(t(12)), "rollupAddress", ROLLUP],
        [new Date(t(10)), "status", "VALIDATING"],
      ],
      [],
      UNIT,
    );
    expect(rows.map(({ title }) => title)).toEqual([
      "Rollup recorded",
      "First seen in the active set",
    ]);
  });
});

describe("foldQueueRuns", () => {
  it("folds long runs of queue events only, keeping every event", () => {
    const queue = (day: number) => [
      event("FailedDeposit", t(day, 2)),
      event("ValidatorQueued", t(day, 1)),
    ];
    const timeline = buildValidatorTimeline(
      [[new Date(t(17)), "status", "VALIDATING"]],
      [
        ...queue(20),
        event("ValidatorQueued", t(19)),
        event("Slashed", t(18), { amount: tokens(1) }),
        // Three queue events with a roll call between them: no run.
        ...queue(17),
        event("ValidatorQueued", t(16, 12)),
        event("Deposit", t(16)),
      ],
      UNIT,
    );

    const folded = foldQueueRuns(timeline);

    expect(
      folded.map((entry) => [entry.source, entry.title, entry.details]),
    ).toEqual([
      [
        "queueRun",
        "3 queue events",
        ["2 entries submitted", "1 deposit failed", "oldest 2026-11-19"],
      ],
      ["l1Event", "Slashed −1 STK", []],
      ["l1Event", "Deposit failed", []],
      [
        "l1Event",
        "Queue entry submitted",
        ["unverified until the queue is processed"],
      ],
      [
        "rollCall",
        "First seen in the active set",
        ["status validating", "seen by the roll call"],
      ],
      [
        "l1Event",
        "Queue entry submitted",
        ["unverified until the queue is processed"],
      ],
      ["l1Event", "Activated", []],
    ]);
    const [run] = folded;
    expect(run?.source === "queueRun" ? run.items : []).toEqual(
      timeline.slice(0, 3),
    );
  });

  it("dates a run beyond the Date range as unavailable", () => {
    const far = 8_640_000_000_000_001;
    const [run] = foldQueueRuns(
      buildValidatorTimeline(
        [],
        [2, 1, 0].map((i) => event("ValidatorQueued", far + i)),
        UNIT,
      ),
    );
    expect(run?.details).toEqual(["3 entries submitted", "oldest —"]);
    expect(ageStr(far)).toBe("—");
  });
});
