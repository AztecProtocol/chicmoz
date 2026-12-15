import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1L2ValidatorState,
  type ChicmozL1L2ValidatorTotals,
  type EthAddress,
  L1L2ValidatorStatus,
} from "@chicmoz-pkg/types";
import { desc, eq, or, sql } from "drizzle-orm";
import {
  l1L2ValidatorProposerTable,
  l1L2ValidatorRollupAddress,
  l1L2ValidatorStakeTable,
  l1L2ValidatorStatusTable,
  l1L2ValidatorTable,
  l1L2ValidatorWithdrawerTable,
} from "../../../schema/l1/l2-validator.js";
import {
  getDisplayedValidators,
  getDisplayedValidatorsByStatus,
  validatorScope,
} from "./displayed.js";
import { getRollCall } from "./roll-call.js";

const newestValidatorRows = () => ({
  rollupAddresses: db()
    .selectDistinctOn([l1L2ValidatorRollupAddress.attesterAddress], {
      attesterAddress: l1L2ValidatorRollupAddress.attesterAddress,
      rollupAddress: l1L2ValidatorRollupAddress.rollupAddress,
      timestamp: l1L2ValidatorRollupAddress.timestamp,
    })
    .from(l1L2ValidatorRollupAddress)
    .orderBy(
      l1L2ValidatorRollupAddress.attesterAddress,
      desc(l1L2ValidatorRollupAddress.timestamp),
    )
    .as("latest_rollup_addresses"),
  stakes: db()
    .selectDistinctOn([l1L2ValidatorStakeTable.attesterAddress], {
      attesterAddress: l1L2ValidatorStakeTable.attesterAddress,
      stake: l1L2ValidatorStakeTable.stake,
      timestamp: l1L2ValidatorStakeTable.timestamp,
    })
    .from(l1L2ValidatorStakeTable)
    .orderBy(
      l1L2ValidatorStakeTable.attesterAddress,
      desc(l1L2ValidatorStakeTable.timestamp),
    )
    .as("latest_stakes"),
  statuses: db()
    .selectDistinctOn([l1L2ValidatorStatusTable.attesterAddress], {
      attesterAddress: l1L2ValidatorStatusTable.attesterAddress,
      status: l1L2ValidatorStatusTable.status,
      timestamp: l1L2ValidatorStatusTable.timestamp,
    })
    .from(l1L2ValidatorStatusTable)
    .orderBy(
      l1L2ValidatorStatusTable.attesterAddress,
      desc(l1L2ValidatorStatusTable.timestamp),
    )
    .as("latest_statuses"),
  withdrawers: db()
    .selectDistinctOn([l1L2ValidatorWithdrawerTable.attesterAddress], {
      attesterAddress: l1L2ValidatorWithdrawerTable.attesterAddress,
      withdrawer: l1L2ValidatorWithdrawerTable.withdrawer,
      timestamp: l1L2ValidatorWithdrawerTable.timestamp,
    })
    .from(l1L2ValidatorWithdrawerTable)
    .orderBy(
      l1L2ValidatorWithdrawerTable.attesterAddress,
      desc(l1L2ValidatorWithdrawerTable.timestamp),
    )
    .as("latest_withdrawers"),
  proposers: db()
    .selectDistinctOn([l1L2ValidatorProposerTable.attesterAddress], {
      attesterAddress: l1L2ValidatorProposerTable.attesterAddress,
      proposer: l1L2ValidatorProposerTable.proposer,
      timestamp: l1L2ValidatorProposerTable.timestamp,
    })
    .from(l1L2ValidatorProposerTable)
    .orderBy(
      l1L2ValidatorProposerTable.attesterAddress,
      desc(l1L2ValidatorProposerTable.timestamp),
    )
    .as("latest_proposers"),
});

/** A validator's newest values, and the time of its newest history row. */
export type StoredValidator = {
  attester: EthAddress;
  rollupAddress: EthAddress;
  firstSeenAt: number;
  stake: bigint;
  status: number;
  withdrawer: EthAddress;
  proposer: EthAddress;
  newestAt: number;
};

/**
 * Every validator whose newest rollup is `rollupAddress`, or whose attester
 * is one of `attesters`, whatever its rollup. Uncapped: a snapshot's exits
 * need its rollup's whole stored set.
 */
export async function getValidatorsForUpdate(
  rollupAddress: EthAddress,
  attesters: EthAddress[],
): Promise<StoredValidator[]> {
  const { rollupAddresses, stakes, statuses, withdrawers, proposers } =
    newestValidatorRows();
  const onRollup = eq(rollupAddresses.rollupAddress, rollupAddress);
  const rows = await db()
    .select({
      attester: l1L2ValidatorTable.attester,
      firstSeenAt: l1L2ValidatorTable.firstSeenAt,
      rollupAddress: rollupAddresses.rollupAddress,
      rollupAddressAt: rollupAddresses.timestamp,
      stake: stakes.stake,
      stakeAt: stakes.timestamp,
      status: statuses.status,
      statusAt: statuses.timestamp,
      withdrawer: withdrawers.withdrawer,
      withdrawerAt: withdrawers.timestamp,
      proposer: proposers.proposer,
      proposerAt: proposers.timestamp,
    })
    .from(l1L2ValidatorTable)
    // A validator's five history tables are first written together, so each
    // has its newest row.
    .innerJoin(
      rollupAddresses,
      eq(rollupAddresses.attesterAddress, l1L2ValidatorTable.attester),
    )
    .innerJoin(stakes, eq(stakes.attesterAddress, l1L2ValidatorTable.attester))
    .innerJoin(
      statuses,
      eq(statuses.attesterAddress, l1L2ValidatorTable.attester),
    )
    .innerJoin(
      withdrawers,
      eq(withdrawers.attesterAddress, l1L2ValidatorTable.attester),
    )
    .innerJoin(
      proposers,
      eq(proposers.attesterAddress, l1L2ValidatorTable.attester),
    )
    .where(
      attesters.length === 0
        ? onRollup
        : or(
            onRollup,
            // sql.param binds one array; a bare array expands to a tuple.
            sql`${l1L2ValidatorTable.attester} = ANY(${sql.param(attesters)}::varchar[])`,
          ),
    );
  return rows.map(
    ({
      rollupAddressAt,
      stakeAt,
      statusAt,
      withdrawerAt,
      proposerAt,
      ...row
    }) => ({
      ...row,
      stake: BigInt(row.stake),
      newestAt: Math.max(
        rollupAddressAt,
        stakeAt,
        statusAt,
        withdrawerAt,
        proposerAt,
      ),
    }),
  );
}

/**
 * The validators shown on `rollupAddress`, else on the chain info's rollup,
 * with `status` only when given; null without chain info.
 */
export async function getAllL1L2Validators(
  status?: L1L2ValidatorStatus,
  options?: { limit?: number; offset?: number; rollupAddress?: EthAddress },
): Promise<ChicmozL1L2ValidatorState[] | null> {
  const scope = await validatorScope(options?.rollupAddress);
  if (scope === null) {
    return null;
  }
  return getDisplayedValidators(scope, {
    status,
    limit: options?.limit ?? 1000,
    offset: options?.offset ?? 0,
  });
}

/**
 * Counts and stake of the validators shown on `rollupAddress`, else on the
 * chain info's rollup, by status, and that rollup's newest roll call.
 */
export async function getValidatorTotals(
  rollupAddress?: EthAddress,
): Promise<ChicmozL1L2ValidatorTotals> {
  const scope = await validatorScope(rollupAddress);
  if (scope === null) {
    return {
      total: 0,
      validating: 0,
      nonValidating: 0,
      statusCounts: {},
    };
  }
  const [result, rollCall] = await Promise.all([
    getDisplayedValidatorsByStatus(scope),
    getRollCall(scope),
  ]);

  const total = result.reduce((sum, row) => sum + row.count, 0);

  const statusCounts = result.reduce<Record<string, number>>((acc, row) => {
    const statusName = L1L2ValidatorStatus[row.status] ?? "UNKNOWN";
    acc[statusName] = row.count;
    return acc;
  }, {});

  const stakeByStatus = result.reduce<Record<string, bigint>>((acc, row) => {
    const statusName = L1L2ValidatorStatus[row.status] ?? "UNKNOWN";
    acc[statusName] = BigInt(row.sumStake);
    return acc;
  }, {});

  const validatingRow = result.find(
    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
    (row) => row.status === L1L2ValidatorStatus.VALIDATING,
  );
  const validating = validatingRow?.count ?? 0;

  const totalStake = result.reduce(
    (sum, row) => sum + BigInt(row.sumStake),
    0n,
  );
  const maxStake = result.reduce(
    (m, row) => (BigInt(row.maxStake) > m ? BigInt(row.maxStake) : m),
    0n,
  );

  return {
    total,
    validating,
    nonValidating: total - validating,
    statusCounts,
    totalStake,
    validatingStake: BigInt(validatingRow?.sumStake ?? "0"),
    maxStake,
    stakeByStatus,
    ...(rollCall === undefined ? {} : { rollCall }),
  };
}
