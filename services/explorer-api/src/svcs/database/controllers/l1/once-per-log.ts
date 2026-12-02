import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { type SQL, and, eq, notExists, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  type PgColumn,
  type PgTable,
  alias,
} from "drizzle-orm/pg-core";

type L1LogTable<K extends string> = PgTable &
  Record<K | "isFinalized", AnyPgColumn>;

/**
 * Every row of an L1 log table except a pending copy whose finalized copy is
 * stored, so each log is listed once, from when it is first seen. `identity`
 * is the unique key without `isFinalized`; a row with a NULL in it has no copy
 * to match and is kept. One NOT EXISTS rather than `isFinalized OR NOT EXISTS`:
 * Postgres plans it as an anti-join, which can probe the unique index.
 */
export const oncePerL1Log = <K extends string>(
  table: L1LogTable<K>,
  identity: readonly K[],
) => {
  const finalizedCopy = alias(table, "finalized_copy") as unknown as L1LogTable<K>;
  return notExists(
    db()
      .select({ one: sql`1` })
      .from(finalizedCopy)
      .where(
        and(
          eq(table.isFinalized, false),
          ...identity.map((column) => eq(finalizedCopy[column], table[column])),
          eq(finalizedCopy.isFinalized, true),
        ),
      ),
  );
};

/** In an upsert, the value the conflicting insert proposed for `column`. */
export const excluded = (column: PgColumn): SQL =>
  sql`excluded.${sql.identifier(column.name)}`;

/**
 * When a delivered frame replaces the stored row of its key. A finalized
 * frame replaces a row that is not, and a frame that is not never replaces a
 * finalized row; a stored NULL counts as not finalized. Within one tier the
 * frame from the higher L1 block wins, or with `finalizedWins: "earliest"`
 * the lower one among finalized frames. Between frames of one tier and one
 * L1 block the last delivered wins; otherwise the order of delivery or
 * replay does not change the stored row.
 */
export const replacesStoredRow = (
  {
    isFinalized,
    l1BlockNumber,
  }: { isFinalized: PgColumn; l1BlockNumber: PgColumn },
  finalizedWins: "latest" | "earliest",
): SQL => {
  const incomingFinal = sql`${excluded(isFinalized)} IS TRUE`;
  const storedFinal = sql`${isFinalized} IS TRUE`;
  const storedLive = sql`${isFinalized} IS NOT TRUE`;
  const later = sql`${excluded(l1BlockNumber)} >= ${l1BlockNumber}`;
  if (finalizedWins === "latest") {
    return sql`(${incomingFinal} AND ${storedLive}) OR ((${incomingFinal}) = (${storedFinal}) AND ${later})`;
  }
  const incomingLive = sql`${excluded(isFinalized)} IS NOT TRUE`;
  const earlier = sql`${excluded(l1BlockNumber)} <= ${l1BlockNumber}`;
  return sql`(${incomingFinal} AND ${storedLive}) OR (${incomingLive} AND ${storedLive} AND ${later}) OR (${incomingFinal} AND ${storedFinal} AND ${earlier})`;
};
