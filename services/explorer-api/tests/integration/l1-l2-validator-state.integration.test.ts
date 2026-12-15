import { type L1L2ValidatorEvent } from "@chicmoz-pkg/message-registry";
import { L1L2ValidatorStatus } from "@chicmoz-pkg/types";
import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

// A validator's state is the newest row of each history table, a DISTINCT ON
// read in Postgres, and the handler's writes depend on the rows it reads
// back: only a real database shows which state wins.

const address = (byte: string) => `0x${byte.repeat(20)}`;
const WITHDRAWER = address("b1");
const STAKE = "200000000000000000000000";
const RAISED_STAKE = "300000000000000000000000";

type EventValidator = L1L2ValidatorEvent["validators"][number];

const validator = (
  rollupAddress: string,
  attester: string,
  seenAt: number,
  stake = STAKE,
): EventValidator => ({
  rollupAddress,
  attester,
  withdrawer: WITHDRAWER,
  proposer: WITHDRAWER,
  stake,
  status: L1L2ValidatorStatus.VALIDATING,
  firstSeenAt: seenAt,
  latestSeenChangeAt: seenAt,
});

/** When the listener read an event: before the API applies it, as in production. */
const readBefore = () => Date.now() - 60_000;

describe("the L1 validator handler", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  const deliverEvent = async (validators: EventValidator[]) => {
    const { l1L2ValidatorHandler } = await import(
      "../../src/events/received/on-l1-l2-validator.js"
    );
    await deliver(l1L2ValidatorHandler, { validators });
  };

  /**
   * Makes `byte`'s address the rollup of the API's chain info. Each test has
   * its own, so a full set one test delivers never covers another's validators.
   */
  const onRollup = async (byte: string) => {
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    const rollupAddress = address(byte);
    await deliver(chainInfoHandler, {
      chainInfo: {
        ...chainInfoEvent.chainInfo,
        l1ContractAddresses: {
          ...chainInfoEvent.chainInfo.l1ContractAddresses,
          rollupAddress,
        },
      },
    });
    return rollupAddress;
  };

  /** The validator's newest rollup, status and stake, read as the API serves them. */
  const newest = async (attester: string, rollupAddress: string) => {
    const { l1 } = await import("../../src/svcs/database/controllers/index.js");
    const stored = await l1.getL1L2Validator(attester, rollupAddress);
    return (
      stored && {
        rollupAddress: stored.rollupAddress,
        status: stored.status,
        stake: stored.stake.toString(),
      }
    );
  };

  const statusRowsOf = async (attester: string) => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1L2ValidatorStatusTable } = await import(
      "../../src/svcs/database/schema/l1/l2-validator.js"
    );
    const { eq } = await import("drizzle-orm");
    return getDb()
      .select({ status: l1L2ValidatorStatusTable.status })
      .from(l1L2ValidatorStatusTable)
      .where(eq(l1L2ValidatorStatusTable.attesterAddress, attester));
  };

  it("keeps the validators a one-validator event omits as the snapshot before it listed them", async () => {
    const rollup = await onRollup("c1");
    const [changed, untouched] = [address("a1"), address("a2")];
    const t = readBefore();

    await deliverEvent([
      validator(rollup, changed, t),
      validator(rollup, untouched, t),
    ]);
    // One validator's deposit, withdrawal or slash, read after the snapshot.
    await deliverEvent([validator(rollup, changed, t + 1000, RAISED_STAKE)]);

    expect(await newest(untouched, rollup)).toEqual({
      rollupAddress: rollup,
      status: L1L2ValidatorStatus.VALIDATING,
      stake: STAKE,
    });
  });

  it("shows a validator whose rollup changes with the status and stake its new rollup lists", async () => {
    // The API's chain info still names the old rollup; the listener reads the new one.
    const oldRollup = await onRollup("c2");
    const newRollup = address("c3");
    const attester = address("a3");
    const t = readBefore();

    await deliverEvent([validator(oldRollup, attester, t)]);
    await deliverEvent([validator(newRollup, attester, t + 1000)]);

    expect(await newest(attester, newRollup)).toEqual({
      rollupAddress: newRollup,
      status: L1L2ValidatorStatus.VALIDATING,
      stake: STAKE,
    });
  });

  it("keeps each validator as the newer snapshot listed it when an older one is applied after it", async () => {
    const rollup = await onRollup("c4");
    const [listedInBoth, joined] = [address("a4"), address("a5")];
    const t = readBefore();
    const older = [validator(rollup, listedInBoth, t)];
    const newer = [
      validator(rollup, listedInBoth, t + 1000),
      validator(rollup, joined, t + 1000),
    ];

    // Both delivered again, as a batch whose offsets were not committed.
    for (const validators of [older, newer, older, newer]) {
      await deliverEvent(validators);
    }

    expect(await newest(joined, rollup)).toEqual({
      rollupAddress: rollup,
      status: L1L2ValidatorStatus.VALIDATING,
      stake: STAKE,
    });
  });

  it("shows a validator newer snapshots omit as exiting, once, when the listener's clock is ahead of the API's", async () => {
    const rollup = await onRollup("c5");
    const [stays, leaves] = [address("a6"), address("a7")];
    const ahead = Date.now() + 10 * 60_000;

    await deliverEvent([
      validator(rollup, stays, ahead),
      validator(rollup, leaves, ahead),
    ]);
    await deliverEvent([validator(rollup, stays, ahead + 1000)]);
    await deliverEvent([validator(rollup, stays, ahead + 2000)]);

    expect([
      await newest(leaves, rollup),
      (await statusRowsOf(leaves)).filter(
        ({ status }) => status === Number(L1L2ValidatorStatus.EXITING),
      ).length,
    ]).toEqual([
      {
        rollupAddress: rollup,
        status: L1L2ValidatorStatus.EXITING,
        stake: "0",
      },
      1,
    ]);
  });
});
