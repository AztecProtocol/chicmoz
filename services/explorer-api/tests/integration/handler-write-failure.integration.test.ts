import {
  type ContractInstanceBalanceEvent,
  type L1L2ValidatorEvent,
} from "@chicmoz-pkg/message-registry";
import { L1L2ValidatorStatus } from "@chicmoz-pkg/types";
import { deliver } from "@chicmoz/test-harness";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

const BALANCE_ADDRESS = `0x${"0d".repeat(32)}`;
const FIRST_ATTESTER = `0x${"a1".repeat(20)}`;
const SECOND_ATTESTER = `0x${"a2".repeat(20)}`;
const THIRD_ATTESTER = `0x${"a3".repeat(20)}`;
const WITHDRAWER = `0x${"b1".repeat(20)}`;
const T0 = Date.UTC(2026, 0, 1);

// The CHECK constraint's SQLSTATE: the handler rejects with the database's error.
const CHECK_VIOLATION = { code: "23514" };

/**
 * Runs `run` while the database refuses a row of `table` whose `column` is
 * `value`: a write that fails while every other statement succeeds.
 */
const whileRefusing = async (
  table: string,
  column: string,
  value: string,
  run: () => Promise<void>,
) => {
  const { getDb } = await import("@chicmoz-pkg/postgres-helper");
  const constraint = `refuse_${table}_${value.slice(2, 10)}`;
  await getDb().execute(
    sql.raw(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraint} CHECK (${column} <> '${value}') NOT VALID`,
    ),
  );
  try {
    await run();
  } finally {
    await getDb().execute(
      sql.raw(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`),
    );
  }
};

const validator = (attester: string, stake: string, changedAt: number) => ({
  rollupAddress: chainInfoEvent.chainInfo.l1ContractAddresses.rollupAddress,
  attester,
  withdrawer: WITHDRAWER,
  proposer: WITHDRAWER,
  stake,
  status: L1L2ValidatorStatus.VALIDATING,
  firstSeenAt: T0,
  latestSeenChangeAt: changedAt,
});

/** Per validator history table, the attester of each row among `attesters`, sorted. */
const historyRowsOf = async (attesters: string[]) => {
  const { getDb } = await import("@chicmoz-pkg/postgres-helper");
  const schema = await import(
    "../../src/svcs/database/schema/l1/l2-validator.js"
  );
  return Promise.all(
    [
      schema.l1L2ValidatorRollupAddress,
      schema.l1L2ValidatorStakeTable,
      schema.l1L2ValidatorStatusTable,
      schema.l1L2ValidatorWithdrawerTable,
      schema.l1L2ValidatorProposerTable,
    ].map(async (table) =>
      (
        await getDb()
          .select({ attester: table.attesterAddress })
          .from(table)
          .where(inArray(table.attesterAddress, attesters))
      )
        .map(({ attester }) => attester)
        .sort(),
    ),
  );
};

describe("a handler whose database write fails", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("rejects a contract instance balance it could not store, so it is delivered again, and stores it once", async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { contractInstanceBalance } = await import(
      "../../src/svcs/database/schema/contract-instance-balance/index.js"
    );
    const { contractInstanceBalanceHandler } = await import(
      "../../src/events/received/on-contract-instance-balance.js"
    );
    const event: ContractInstanceBalanceEvent = {
      contractAddress: BALANCE_ADDRESS,
      balance: "1000",
      timestamp: T0,
    };

    await whileRefusing(
      "contract_instance_balance",
      "contract_address",
      BALANCE_ADDRESS,
      () =>
        expect(
          deliver(contractInstanceBalanceHandler, event),
        ).rejects.toMatchObject(CHECK_VIOLATION),
    );
    await deliver(contractInstanceBalanceHandler, event);
    await deliver(contractInstanceBalanceHandler, event);

    expect(
      await getDb()
        .select({
          balance: contractInstanceBalance.balance,
          timestamp: contractInstanceBalance.timestamp,
        })
        .from(contractInstanceBalance)
        .where(eq(contractInstanceBalance.contractAddress, BALANCE_ADDRESS)),
    ).toEqual([{ balance: "1000", timestamp: T0 }]);
  });

  it("rejects a validator event one of whose validators it could not store, so it is delivered again, and stores each validator once", async () => {
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    const { l1L2ValidatorHandler } = await import(
      "../../src/events/received/on-l1-l2-validator.js"
    );
    // The handler stores nothing before the chain's info is known.
    await deliver(chainInfoHandler, chainInfoEvent);
    const attesters = [FIRST_ATTESTER, SECOND_ATTESTER];
    const event: L1L2ValidatorEvent = {
      validators: attesters.map((attester) => validator(attester, "200", T0)),
    };

    await whileRefusing(
      "l1_l2_validator_stake",
      "attester_address",
      SECOND_ATTESTER,
      () =>
        expect(deliver(l1L2ValidatorHandler, event)).rejects.toMatchObject(
          CHECK_VIOLATION,
        ),
    );
    const afterFailure = await historyRowsOf(attesters);
    await deliver(l1L2ValidatorHandler, event);
    await deliver(l1L2ValidatorHandler, event);

    expect([afterFailure, await historyRowsOf(attesters)]).toEqual([
      Array(5).fill([FIRST_ATTESTER]),
      Array(5).fill([FIRST_ATTESTER, SECOND_ATTESTER]),
    ]);
  });

  it("adds nothing for validator events delivered again after a newer one", async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1L2ValidatorStakeTable, l1L2ValidatorStatusTable } = await import(
      "../../src/svcs/database/schema/l1/l2-validator.js"
    );
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    const { l1L2ValidatorHandler } = await import(
      "../../src/events/received/on-l1-l2-validator.js"
    );
    await deliver(chainInfoHandler, chainInfoEvent);
    const first = { validators: [validator(THIRD_ATTESTER, "300", T0)] };
    // Changes only the stake.
    const second = { validators: [validator(THIRD_ATTESTER, "200", T0 + 1)] };
    // Changes the stake and the status.
    const third = {
      validators: [
        {
          ...validator(THIRD_ATTESTER, "100", T0 + 2),
          status: L1L2ValidatorStatus.LIVING,
        },
      ],
    };

    // All three stored, then the last two delivered again, as a batch whose offsets were not committed.
    for (const event of [first, second, third, second, third]) {
      await deliver(l1L2ValidatorHandler, event);
    }

    expect([
      await getDb()
        .select({
          stake: l1L2ValidatorStakeTable.stake,
          timestamp: l1L2ValidatorStakeTable.timestamp,
        })
        .from(l1L2ValidatorStakeTable)
        .where(eq(l1L2ValidatorStakeTable.attesterAddress, THIRD_ATTESTER))
        .orderBy(asc(l1L2ValidatorStakeTable.timestamp)),
      await getDb()
        .select({
          status: l1L2ValidatorStatusTable.status,
          timestamp: l1L2ValidatorStatusTable.timestamp,
        })
        .from(l1L2ValidatorStatusTable)
        .where(eq(l1L2ValidatorStatusTable.attesterAddress, THIRD_ATTESTER))
        .orderBy(asc(l1L2ValidatorStatusTable.timestamp)),
    ]).toEqual([
      [
        { stake: "300", timestamp: T0 },
        { stake: "200", timestamp: T0 + 1 },
        { stake: "100", timestamp: T0 + 2 },
      ],
      [
        { status: L1L2ValidatorStatus.VALIDATING, timestamp: T0 },
        { status: L1L2ValidatorStatus.LIVING, timestamp: T0 + 2 },
      ],
    ]);
  });
});
