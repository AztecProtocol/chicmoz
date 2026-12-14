import { L1L2ValidatorEvent } from "@chicmoz-pkg/message-registry";
import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { ChicmozL1L2Validator, L1L2ValidatorStatus } from "@chicmoz-pkg/types";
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
import { getAllL1L2Validators } from "./get-multiple.js";
import { getL1L2Validator } from "./get-single.js";

const historyTables = [
  l1L2ValidatorRollupAddress,
  l1L2ValidatorStakeTable,
  l1L2ValidatorStatusTable,
  l1L2ValidatorWithdrawerTable,
  l1L2ValidatorProposerTable,
];

export async function updateValidatorsState(
  event: L1L2ValidatorEvent,
): Promise<void> {
  const eventValidators = event.validators.map((validator) => ({
    ...validator,
    stake: BigInt(validator.stake),
  }));
  const currentDbValues = await getAllL1L2Validators();
  if (currentDbValues === null) {
    return;
  }
  for (const dbValidator of currentDbValues) {
    const found = eventValidators.find(
      (eventValidator) =>
        eventValidator.attester === dbValidator.attester &&
        eventValidator.rollupAddress === dbValidator.rollupAddress,
    );
    if (!found && dbValidator.status !== L1L2ValidatorStatus.EXITING) {
      logger.info(
        `🤖 L1L2 validator ${dbValidator.attester} not found in event, setting to EXITING`,
      );
      await _store(
        {
          ...dbValidator,
          latestSeenChangeAt: new Date().getTime(),
          status: L1L2ValidatorStatus.EXITING,
          stake: 0n,
        },
        dbValidator,
      );
    }
  }
  for (const validator of eventValidators) {
    const found = currentDbValues.find(
      (v) => v.attester === validator.attester,
    );
    const currentValues = found
      ? found
      : await getL1L2Validator(validator.attester, validator.rollupAddress);
    await _store(validator, currentValues);
  }
}

async function _store(
  toStore: ChicmozL1L2Validator,
  currentDbValues: ChicmozL1L2Validator | null,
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
    rollupAddress:
      !currentDbValues || currentDbValues.rollupAddress !== rollupAddress,
    stake: !currentDbValues || currentDbValues.stake !== stake,
    status: !currentDbValues || currentDbValues.status !== status,
    withdrawer: !currentDbValues || currentDbValues.withdrawer !== withdrawer,
    proposer: !currentDbValues || currentDbValues.proposer !== proposer,
  };
  if (!Object.values(changes).some(Boolean)) {
    return;
  }

  await db().transaction(async (tx) => {
    // Changes are found against the newest stored values, so an event delivered
    // again after a newer one finds its changes again. The history holds one
    // change per validator and time, written whole: one already there is kept.
    for (const table of historyTables) {
      const [stored] = await tx
        .select({ attester: table.attesterAddress })
        .from(table)
        .where(
          and(
            eq(table.attesterAddress, attester),
            eq(table.timestamp, latestSeenChangeAt),
          ),
        )
        .limit(1);
      if (stored) {
        return;
      }
    }

    if (!currentDbValues) {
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

export async function storeL1L2Validator(
  validator: ChicmozL1L2Validator,
): Promise<void> {
  const currentDbValues = await getL1L2Validator(validator.attester);
  await _store(validator, currentDbValues);
}
