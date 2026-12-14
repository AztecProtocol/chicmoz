import {
  type ContractInstanceBalanceEvent,
  type L1L2ValidatorEvent,
} from "@chicmoz-pkg/message-registry";
import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

const BALANCE_ADDRESS = `0x${"0d".repeat(32)}`;
const FIRST_ATTESTER = `0x${"a1".repeat(20)}`;
const SECOND_ATTESTER = `0x${"a2".repeat(20)}`;
const WITHDRAWER = `0x${"b1".repeat(20)}`;
const T0 = Date.UTC(2026, 0, 1);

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
  const { sql } = await import("drizzle-orm");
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

// The CHECK constraint's SQLSTATE: the handler rejects with the database's error.
const CHECK_VIOLATION = { code: "23514" };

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
    const { eq } = await import("drizzle-orm");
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
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { L1L2ValidatorStatus } = await import("@chicmoz-pkg/types");
    const schema = await import(
      "../../src/svcs/database/schema/l1/l2-validator.js"
    );
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    const { l1L2ValidatorHandler } = await import(
      "../../src/events/received/on-l1-l2-validator.js"
    );
    // The handler stores nothing before the chain's info is known.
    await deliver(chainInfoHandler, chainInfoEvent);
    const validator = (attester: string) => ({
      rollupAddress: chainInfoEvent.chainInfo.l1ContractAddresses.rollupAddress,
      attester,
      withdrawer: WITHDRAWER,
      proposer: WITHDRAWER,
      stake: "200000000000000000000000",
      status: L1L2ValidatorStatus.VALIDATING,
      firstSeenAt: T0,
      latestSeenChangeAt: T0,
    });
    const event: L1L2ValidatorEvent = {
      validators: [validator(FIRST_ATTESTER), validator(SECOND_ATTESTER)],
    };

    // The first validator is stored, then the second's write fails.
    await whileRefusing(
      "l1_l2_validator_stake",
      "attester_address",
      SECOND_ATTESTER,
      () =>
        expect(deliver(l1L2ValidatorHandler, event)).rejects.toMatchObject(
          CHECK_VIOLATION,
        ),
    );
    await deliver(l1L2ValidatorHandler, event);
    await deliver(l1L2ValidatorHandler, event);

    for (const table of [
      schema.l1L2ValidatorRollupAddress,
      schema.l1L2ValidatorStakeTable,
      schema.l1L2ValidatorStatusTable,
      schema.l1L2ValidatorWithdrawerTable,
      schema.l1L2ValidatorProposerTable,
    ]) {
      const rows = await getDb()
        .select({ attester: table.attesterAddress })
        .from(table);
      expect(rows.map(({ attester }) => attester).sort()).toEqual([
        FIRST_ATTESTER,
        SECOND_ATTESTER,
      ]);
    }
  });
});
