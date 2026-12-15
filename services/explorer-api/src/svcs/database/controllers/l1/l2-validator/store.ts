import { type Heartbeat } from "@chicmoz-pkg/message-bus";
import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1L2Validator,
  type EthAddress,
  L1L2ValidatorStatus,
} from "@chicmoz-pkg/types";
import { and, eq } from "drizzle-orm";
import { logger } from "../../../../../logger.js";
import {
  l1L2ValidatorProposerTable,
  l1L2ValidatorRollupAddress,
  l1L2ValidatorStakeTable,
  l1L2ValidatorStatusTable,
  l1L2ValidatorTable,
  l1L2ValidatorWithdrawerTable,
} from "../../../schema/l1/l2-validator.js";
import {
  type StoredValidator,
  getValidatorsForUpdate,
} from "./get-multiple.js";

/** The full active set of one rollup, as read at `observedAt`. */
export type ValidatorSnapshot = {
  rollupAddress: EthAddress;
  observedAt: number;
  validators: ChicmozL1L2Validator[];
};

const EXITING: number = L1L2ValidatorStatus.EXITING;

const historyTables = [
  l1L2ValidatorRollupAddress,
  l1L2ValidatorStakeTable,
  l1L2ValidatorStatusTable,
  l1L2ValidatorWithdrawerTable,
  l1L2ValidatorProposerTable,
];

/**
 * A validator of the snapshot's rollup it omits becomes EXITING with stake 0
 * at the snapshot's time; a listed one gets the fields that changed, at its
 * own time. Either is skipped when the validator's stored history is not
 * older, so a snapshot delivered again, or an older one after it, writes
 * nothing.
 */
export async function updateValidatorsState(
  { rollupAddress, observedAt, validators }: ValidatorSnapshot,
  heartbeat: Heartbeat,
): Promise<void> {
  const stored = await getValidatorsForUpdate(
    rollupAddress,
    validators.map(({ attester }) => attester),
  );
  const storedByAttester = new Map(stored.map((it) => [it.attester, it]));
  const listed = new Set(validators.map(({ attester }) => attester));
  let exited = 0;
  for (const it of stored) {
    if (
      it.rollupAddress === rollupAddress &&
      !listed.has(it.attester) &&
      it.status !== EXITING &&
      it.newestAt < observedAt
    ) {
      await heartbeat();
      await _store(
        { ...it, status: EXITING, stake: 0n, latestSeenChangeAt: observedAt },
        it,
      );
      exited++;
    }
  }
  for (const validator of validators) {
    const current = storedByAttester.get(validator.attester) ?? null;
    if (current && validator.latestSeenChangeAt <= current.newestAt) {
      continue;
    }
    await heartbeat();
    await _store(validator, current);
  }
  logger.info(
    `🤖 L1 validator snapshot of rollup ${rollupAddress} at ${observedAt}: ${validators.length} listed, ${exited} marked EXITING`,
  );
}

type ValidatorValues = Omit<StoredValidator, "newestAt"> & {
  latestSeenChangeAt: number;
};

async function _store(
  toStore: ValidatorValues,
  current: StoredValidator | null,
): Promise<void> {
  const {
    attester,
    rollupAddress,
    firstSeenAt,
    stake,
    status,
    withdrawer,
    proposer,
    latestSeenChangeAt,
  } = toStore;
  const changes = {
    rollupAddress: !current || current.rollupAddress !== rollupAddress,
    stake: !current || current.stake !== stake,
    status: !current || current.status !== status,
    withdrawer: !current || current.withdrawer !== withdrawer,
    proposer: !current || current.proposer !== proposer,
  };
  if (!Object.values(changes).some(Boolean)) {
    return;
  }

  await db().transaction(async (tx) => {
    // The caller's read can be stale: a handler that read the same rows may
    // have committed this validator's change at this time since. The history
    // holds one change per validator and time, written whole, so that one is
    // kept.
    for (const table of historyTables) {
      const [found] = await tx
        .select({ attester: table.attesterAddress })
        .from(table)
        .where(
          and(
            eq(table.attesterAddress, attester),
            eq(table.timestamp, latestSeenChangeAt),
          ),
        )
        .limit(1);
      if (found) {
        return;
      }
    }

    if (!current) {
      await tx
        .insert(l1L2ValidatorTable)
        .values({ attester, firstSeenAt })
        .onConflictDoNothing();
    }
    if (changes.rollupAddress) {
      await tx.insert(l1L2ValidatorRollupAddress).values({
        attesterAddress: attester,
        rollupAddress,
        timestamp: latestSeenChangeAt,
      });
    }
    if (changes.stake) {
      await tx.insert(l1L2ValidatorStakeTable).values({
        attesterAddress: attester,
        stake: stake.toString(),
        timestamp: latestSeenChangeAt,
      });
    }
    if (changes.status) {
      await tx.insert(l1L2ValidatorStatusTable).values({
        attesterAddress: attester,
        status,
        timestamp: latestSeenChangeAt,
      });
    }
    if (changes.withdrawer) {
      await tx.insert(l1L2ValidatorWithdrawerTable).values({
        attesterAddress: attester,
        withdrawer,
        timestamp: latestSeenChangeAt,
      });
    }
    if (changes.proposer) {
      await tx.insert(l1L2ValidatorProposerTable).values({
        attesterAddress: attester,
        proposer,
        timestamp: latestSeenChangeAt,
      });
    }
  });
}
