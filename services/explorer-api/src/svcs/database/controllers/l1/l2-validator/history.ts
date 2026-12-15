import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  ChicmozL1L2ValidatorHistoryEntry,
  EthAddress,
  L1L2ValidatorStatus,
  chicmozL1L2ValidatorHistoryEntrySchema,
} from "@chicmoz-pkg/types";
import { desc, eq, sql } from "drizzle-orm";
import {
  l1L2ValidatorProposerTable,
  l1L2ValidatorRollupAddress,
  l1L2ValidatorStakeTable,
  l1L2ValidatorStatusTable,
  l1L2ValidatorTable,
  l1L2ValidatorWithdrawerTable,
} from "../../../schema/l1/l2-validator.js";

/** The attester's history, newest first; the attester in any letter case. */
export async function getL1L2ValidatorHistory(
  attester: EthAddress,
): Promise<ChicmozL1L2ValidatorHistoryEntry[]> {
  // History rows use the case the roll call stored; a validator shown from
  // an L1 read alone is served lowercase.
  const [stored] = await db()
    .select({ attester: l1L2ValidatorTable.attester })
    .from(l1L2ValidatorTable)
    .where(
      sql`lower(${l1L2ValidatorTable.attester}) = ${attester.toLowerCase()}`,
    )
    .limit(1);
  if (stored === undefined) {
    return [];
  }
  const attesterAddress = stored.attester;
  const result = await db()
    .select({
      timestamp: l1L2ValidatorStakeTable.timestamp,
      keyChanged: sql<string>`'stake'`,
      newValue: sql<string>`CAST(${l1L2ValidatorStakeTable.stake} AS TEXT)`,
    })
    .from(l1L2ValidatorStakeTable)
    .where(eq(l1L2ValidatorStakeTable.attesterAddress, attesterAddress))
    .union(
      db()
        .select({
          timestamp: l1L2ValidatorStatusTable.timestamp,
          keyChanged: sql<string>`'status'`,
          newValue: sql<string>`CAST(${l1L2ValidatorStatusTable.status} AS TEXT)`,
        })
        .from(l1L2ValidatorStatusTable)
        .where(eq(l1L2ValidatorStatusTable.attesterAddress, attesterAddress))
    )
    .union(
      db()
        .select({
          timestamp: l1L2ValidatorWithdrawerTable.timestamp,
          keyChanged: sql<string>`'withdrawer'`,
          newValue: l1L2ValidatorWithdrawerTable.withdrawer,
        })
        .from(l1L2ValidatorWithdrawerTable)
        .where(
          eq(l1L2ValidatorWithdrawerTable.attesterAddress, attesterAddress)
        )
    )
    .union(
      db()
        .select({
          timestamp: l1L2ValidatorProposerTable.timestamp,
          keyChanged: sql<string>`'proposer'`,
          newValue: l1L2ValidatorProposerTable.proposer,
        })
        .from(l1L2ValidatorProposerTable)
        .where(eq(l1L2ValidatorProposerTable.attesterAddress, attesterAddress))
    )
    // The only record of a move through the GSE bonus set: it emits no event.
    .union(
      db()
        .select({
          timestamp: l1L2ValidatorRollupAddress.timestamp,
          keyChanged: sql<string>`'rollupAddress'`,
          newValue: l1L2ValidatorRollupAddress.rollupAddress,
        })
        .from(l1L2ValidatorRollupAddress)
        .where(eq(l1L2ValidatorRollupAddress.attesterAddress, attesterAddress))
    )
    .orderBy(desc(sql`timestamp`))
    .execute();

  return result.map(({ timestamp, keyChanged, newValue }) =>
    chicmozL1L2ValidatorHistoryEntrySchema.parse([
      new Date(timestamp),
      keyChanged,
      keyChanged === "status"
        ? L1L2ValidatorStatus[
            newValue as keyof typeof L1L2ValidatorStatus
          ].toString()
        : newValue,
    ])
  );
}
