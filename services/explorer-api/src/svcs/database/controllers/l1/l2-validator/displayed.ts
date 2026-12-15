import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1L2ValidatorObservation,
  type ChicmozL1L2ValidatorState,
  type EthAddress,
  L1L2ValidatorStatus,
  chicmozL1L2ValidatorObservationSchema,
  chicmozL1L2ValidatorStateSchema,
} from "@chicmoz-pkg/types";
import { type SQL, sql } from "drizzle-orm";
import { type PgTable } from "drizzle-orm/pg-core";
import { L2_NETWORK_ID } from "../../../../../environment.js";
import { logger } from "../../../../../logger.js";
import {
  l1L2ValidatorL1ReadTable,
  l1L2ValidatorProposerTable,
  l1L2ValidatorRollCallTable,
  l1L2ValidatorRollupAddress,
  l1L2ValidatorStakeTable,
  l1L2ValidatorStatusTable,
  l1L2ValidatorTable,
  l1L2ValidatorWithdrawerTable,
} from "../../../schema/l1/l2-validator.js";
import { getL2ChainInfo } from "../../l2/index.js";
import { newestRollCallHeight } from "./roll-call.js";

const VALIDATING = sql.raw(String(L1L2ValidatorStatus.VALIDATING));
const EXITING = sql.raw(String(L1L2ValidatorStatus.EXITING));

/**
 * The rollup a validator read is scoped to, lowercase: the one asked for, else
 * the chain info's. Null without chain info.
 */
export const validatorScope = async (
  rollupAddress?: EthAddress,
): Promise<string | null> => {
  if (rollupAddress !== undefined) {
    return rollupAddress.toLowerCase();
  }
  const chainInfo = await getL2ChainInfo(L2_NETWORK_ID);
  if (chainInfo === null) {
    logger.error("Chain info not found");
    return null;
  }
  return chainInfo.l1ContractAddresses.rollupAddress.toLowerCase();
};

/** The newest row of a history table for the attester `v.attester`, as `alias`. */
const newestOf = (table: PgTable, column: string, alias: string) =>
  sql`CROSS JOIN LATERAL (SELECT x.${sql.raw(column)} AS value, x.timestamp FROM ${table} x WHERE x.attester_address = v.attester ORDER BY x.timestamp DESC LIMIT 1) ${sql.raw(alias)}`;

/**
 * The validators shown on rollup `scope` (lowercase), one row per attester,
 * as the FROM item `d`; with `attester` (lowercase), that one only. It joins
 * the roll call's state of the validators whose newest rollup is `scope` (C)
 * with the newest L1 read of each attester on `scope` (R), and shows:
 * 1. R when it is at least as new as the rollup's newest roll call (H): at
 *    or above H's highest height, and by wall clock too when the newest roll
 *    call carried no height; without H, when no older than C's newest change;
 * 2. else R when it is not VALIDATING and C is absent or inferred (EXITING
 *    with stake 0; the roll call lists only validators with stake): an
 *    attester registers once, so a non-active read belongs to its one life;
 * 3. else C;
 * 4. else (R alone, VALIDATING, older than a roll call that did not list it)
 *    EXITING with stake 0, inferred, as of H.
 */
const displayed = (scope: string, attester?: string): SQL => sql`(
  WITH h AS (
    SELECT observed_at AS h_observed_at, l1_block_number AS h_floor,
      ${newestRollCallHeight} AS h_height
    FROM ${l1L2ValidatorRollCallTable} WHERE rollup_address = ${scope}
  ), c AS (
    SELECT v.attester AS c_attester, v.first_seen_at AS c_first_seen_at,
      ra.value AS c_rollup_address, s.value AS c_stake, st.value AS c_status,
      w.value AS c_withdrawer, p.value AS c_proposer,
      GREATEST(s.timestamp, st.timestamp, w.timestamp, p.timestamp) AS c_latest_seen_change_at,
      GREATEST(ra.timestamp, s.timestamp, st.timestamp, w.timestamp, p.timestamp) AS c_newest_at
    FROM ${l1L2ValidatorTable} v
    ${newestOf(l1L2ValidatorRollupAddress, "rollup_address", "ra")}
    ${newestOf(l1L2ValidatorStakeTable, "stake", "s")}
    ${newestOf(l1L2ValidatorStatusTable, "status", "st")}
    ${newestOf(l1L2ValidatorWithdrawerTable, "withdrawer", "w")}
    ${newestOf(l1L2ValidatorProposerTable, "proposer", "p")}
    WHERE lower(ra.value) = ${scope}
      ${attester === undefined ? sql`` : sql`AND lower(v.attester) = ${attester}`}
  ), r AS (
    SELECT attester_address AS r_attester, rollup_address AS r_rollup_address,
      first_observed_at AS r_first_observed_at, observed_at AS r_observed_at,
      l1_block_number AS r_l1_block_number, status AS r_status,
      effective_balance AS r_effective_balance, withdrawer AS r_withdrawer,
      exit_amount AS r_exit_amount, exit_exitable_at AS r_exit_exitable_at,
      exit_recipient_or_withdrawer AS r_exit_recipient_or_withdrawer,
      exit_is_recipient AS r_exit_is_recipient
    FROM ${l1L2ValidatorL1ReadTable} WHERE rollup_address = ${scope}
      ${attester === undefined ? sql`` : sql`AND attester_address = ${attester}`}
  ), j AS (
    SELECT c.*, r.*, h.*,
      r_attester IS NOT NULL AND (
        CASE WHEN h_observed_at IS NULL
          THEN c_newest_at IS NULL OR r_observed_at >= c_newest_at
          ELSE (h_floor IS NULL OR r_l1_block_number >= h_floor)
            AND (h_height IS NOT NULL OR r_observed_at >= h_observed_at)
        END
        OR (r_status <> ${VALIDATING}
          AND (c_attester IS NULL OR (c_status = ${EXITING} AND c_stake = 0)))
      ) AS shows_read
    FROM c FULL JOIN r ON lower(c_attester) = r_attester
    LEFT JOIN h ON true
  )
  SELECT coalesce(c_attester, r_attester) AS attester,
    coalesce(c_rollup_address, r_rollup_address) AS rollup_address,
    coalesce(c_first_seen_at, r_first_observed_at) AS first_seen_at,
    CASE WHEN shows_read THEN r_effective_balance WHEN c_attester IS NULL THEN 0 ELSE c_stake END AS stake,
    CASE WHEN shows_read THEN r_status WHEN c_attester IS NULL THEN ${EXITING} ELSE c_status END AS status,
    CASE WHEN shows_read OR c_attester IS NULL THEN r_withdrawer ELSE c_withdrawer END AS withdrawer,
    coalesce(c_proposer, r_withdrawer) AS proposer,
    CASE WHEN shows_read THEN GREATEST(c_latest_seen_change_at, r_observed_at)
      -- Rule 4, which needs H: without H, a read alone is always shown.
      WHEN c_attester IS NULL THEN h_observed_at
      ELSE c_latest_seen_change_at END AS latest_seen_change_at,
    CASE WHEN shows_read THEN 'l1Read'
      WHEN c_attester IS NOT NULL AND NOT (c_status = ${EXITING} AND c_stake = 0) THEN 'rollCall'
      ELSE 'rollCallInferred' END AS status_source,
    CASE WHEN shows_read THEN r_observed_at ELSE h_observed_at END AS as_of_observed_at,
    CASE WHEN shows_read THEN r_l1_block_number ELSE h_height END AS as_of_l1_block_number,
    CASE WHEN shows_read THEN r_exit_amount END AS exit_amount,
    CASE WHEN shows_read THEN r_exit_exitable_at END AS exit_exitable_at,
    CASE WHEN shows_read THEN r_exit_recipient_or_withdrawer END AS exit_recipient_or_withdrawer,
    CASE WHEN shows_read THEN r_exit_is_recipient END AS exit_is_recipient
  FROM j
) d`;

/** A row of `displayed`, as node-postgres reads it: bigint and numeric as strings. */
type DisplayedRow = {
  attester: string;
  rollup_address: string;
  first_seen_at: string;
  stake: string;
  status: number;
  withdrawer: string;
  proposer: string;
  latest_seen_change_at: string;
  status_source: string;
  as_of_observed_at: string | null;
  as_of_l1_block_number: string | null;
  exit_amount: string | null;
  exit_exitable_at: string | null;
  exit_recipient_or_withdrawer: string | null;
  exit_is_recipient: boolean | null;
};

const toValidatorState = (row: DisplayedRow): ChicmozL1L2ValidatorState =>
  chicmozL1L2ValidatorStateSchema.parse({
    attester: row.attester,
    rollupAddress: row.rollup_address,
    firstSeenAt: Number(row.first_seen_at),
    stake: row.stake,
    status: row.status,
    withdrawer: row.withdrawer,
    proposer: row.proposer,
    latestSeenChangeAt: Number(row.latest_seen_change_at),
    statusSource: row.status_source,
    statusAsOf:
      row.as_of_observed_at === null
        ? undefined
        : {
            observedAt: Number(row.as_of_observed_at),
            l1BlockNumber: row.as_of_l1_block_number ?? undefined,
          },
    exit:
      row.exit_amount === null
        ? undefined
        : {
            amount: row.exit_amount,
            exitableAt: Number(row.exit_exitable_at),
            recipientOrWithdrawer: row.exit_recipient_or_withdrawer,
            isRecipient: row.exit_is_recipient,
          },
  });

/**
 * Runs a read of the whole rollup without JIT: the lateral reads inflate the
 * plan's cost past the JIT thresholds, and compiling takes longer than the
 * read.
 */
const readWithoutJit = <T extends Record<string, unknown>>(query: SQL) =>
  db().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`);
    return (await tx.execute<T>(query)).rows;
  });

/** The validator shown for the attester on rollup `scope` (lowercase), or null. */
export const getDisplayedValidator = async (
  scope: string,
  attester: EthAddress,
): Promise<ChicmozL1L2ValidatorState | null> => {
  const { rows } = await db().execute<DisplayedRow>(
    sql`SELECT d.* FROM ${displayed(scope, attester.toLowerCase())} LIMIT 1`,
  );
  return rows.length === 0 ? null : toValidatorState(rows[0]);
};

/**
 * The validators shown on rollup `scope` (lowercase), with `status` only when
 * given, by stake, then newest first seen, then attester.
 */
export const getDisplayedValidators = async (
  scope: string,
  {
    status,
    limit,
    offset,
  }: { status?: L1L2ValidatorStatus; limit: number; offset: number },
): Promise<ChicmozL1L2ValidatorState[]> => {
  const rows = await readWithoutJit<DisplayedRow>(sql`
    SELECT d.* FROM ${displayed(scope)}
    ${status === undefined ? sql`` : sql`WHERE d.status = ${status}`}
    ORDER BY d.stake DESC, d.first_seen_at DESC, lower(d.attester)
    LIMIT ${limit} OFFSET ${offset}`);
  return rows.map(toValidatorState);
};

/**
 * Count, stake sum and greatest stake of the validators shown on rollup
 * `scope` (lowercase), by status, and the rollup's newest roll call, from one
 * statement so both come from one snapshot.
 */
export const getDisplayedTotals = async (
  scope: string,
): Promise<{
  byStatus: {
    status: number;
    count: number;
    sumStake: string;
    maxStake: string;
  }[];
  rollCall?: ChicmozL1L2ValidatorObservation;
}> => {
  // One row per status, or one row without a status when none is shown.
  const rows = await readWithoutJit<{
    roll_call_observed_at: string | null;
    roll_call_l1_block_number: string | null;
    status: number | null;
    count: number;
    sum_stake: string;
    max_stake: string;
  }>(sql`
    SELECT h.observed_at AS roll_call_observed_at,
      h.l1_block_number AS roll_call_l1_block_number, t.*
    FROM (SELECT 1) one
    LEFT JOIN (
      SELECT observed_at, ${newestRollCallHeight} AS l1_block_number
      FROM ${l1L2ValidatorRollCallTable} WHERE rollup_address = ${scope}
    ) h ON true
    LEFT JOIN (
      SELECT d.status, count(*)::int AS count,
        coalesce(sum(d.stake), 0)::text AS sum_stake,
        coalesce(max(d.stake), 0)::text AS max_stake
      FROM ${displayed(scope)} GROUP BY d.status
    ) t ON true`);
  const [{ roll_call_observed_at, roll_call_l1_block_number }] = rows;
  return {
    byStatus: rows.flatMap(({ status, count, sum_stake, max_stake }) =>
      status === null
        ? []
        : [{ status, count, sumStake: sum_stake, maxStake: max_stake }],
    ),
    ...(roll_call_observed_at === null
      ? {}
      : {
          rollCall: chicmozL1L2ValidatorObservationSchema.parse({
            observedAt: Number(roll_call_observed_at),
            l1BlockNumber: roll_call_l1_block_number ?? undefined,
          }),
        }),
  };
};
