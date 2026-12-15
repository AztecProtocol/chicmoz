import {
  type ChicmozL1L2ValidatorState,
  L1L2ValidatorStatus,
} from "@chicmoz-pkg/types";
import { describe, expect, it } from "vitest";
import {
  type ValidatorStatusKey,
  statusFreshnessText,
  validatorDisplayState,
} from "./validator-status";

const { NONE, VALIDATING, ZOMBIE, EXITING } = L1L2ValidatorStatus;
const NOW = Date.UTC(2026, 11, 15, 12);
const H = 3_600_000;
const exitAt = (
  exitableAt: number,
  isRecipient = true,
): NonNullable<ChicmozL1L2ValidatorState["exit"]> => ({
  amount: 175_000n * 10n ** 18n,
  exitableAt,
  recipientOrWithdrawer: "0x4539bcfC22dc4EeFAd668a129B6a65C8bF66978d",
  isRecipient,
});

type Shown = Pick<
  ChicmozL1L2ValidatorState,
  "status" | "statusSource" | "exit"
>;

describe("validatorDisplayState", () => {
  // The roll call's EXITING is "no longer listed"; only an L1 read may call a
  // validator exiting, so the source decides as much as the status does.
  it.each<[string, Shown, ValidatorStatusKey, string, string | undefined]>([
    [
      "a read, validating",
      { status: VALIDATING, statusSource: "l1Read" },
      "validating",
      "validating",
      undefined,
    ],
    [
      "a read, exiting",
      { status: EXITING, statusSource: "l1Read", exit: exitAt(NOW + 76 * H) },
      "exiting",
      "exiting",
      "unlocks in 3d 4h",
    ],
    [
      "a read, zombie",
      {
        status: ZOMBIE,
        statusSource: "l1Read",
        exit: exitAt(NOW - H, false),
      },
      "exit-pending",
      "exit pending recipient",
      "unlock time passed",
    ],
    [
      "a read whose exit contradicts its status",
      { status: EXITING, statusSource: "l1Read", exit: exitAt(NOW, false) },
      "exiting",
      "exiting",
      undefined,
    ],
    [
      "a read, none",
      { status: NONE, statusSource: "l1Read" },
      "not-staked",
      "not staked",
      undefined,
    ],
    [
      "an inference over a validating status",
      { status: VALIDATING, statusSource: "rollCallInferred" },
      "left",
      "left active set",
      undefined,
    ],
    [
      "a roll call, validating",
      { status: VALIDATING, statusSource: "rollCall" },
      "validating",
      "validating",
      undefined,
    ],
    [
      "a roll call's exiting, with an exit",
      { status: EXITING, statusSource: "rollCall", exit: exitAt(NOW + H) },
      "left",
      "left active set",
      undefined,
    ],
    [
      "an API without reads",
      { status: EXITING },
      "left",
      "left active set",
      undefined,
    ],
  ])("%s", (_, validator, key, label, unlock) => {
    const shown = validatorDisplayState(validator, NOW);
    expect([shown.key, shown.label, shown.unlock]).toEqual([
      key,
      label,
      unlock,
    ]);
  });

  it("counts down to the unlock, which has passed at exitableAt", () => {
    const exiting = (exitableAt: number) =>
      validatorDisplayState(
        { status: EXITING, statusSource: "l1Read", exit: exitAt(exitableAt) },
        NOW,
      ).unlock;
    expect(exiting(NOW + 1)).toBe("unlocks in 1s");
    expect(exiting(NOW)).toBe("unlock time passed");
    // The response schema accepts any safe integer; a Date holds less.
    expect(exiting(Number.MAX_SAFE_INTEGER)).toBe("unlock time unavailable");
  });
});

describe("statusFreshnessText", () => {
  it("leaves out an unknown block", () => {
    expect(
      statusFreshnessText({
        statusSource: "l1Read",
        statusAsOf: { observedAt: Date.now() - 2 * H },
      }),
    ).toBe("status from an L1 read 2h 0m ago");
  });
});
