import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { and, eq, getTableColumns, max, sql } from "drizzle-orm";
import { heightsTable } from "../schema.js";

export type PartialDbError = {
  code: string;
  detail: string;
};

/** One event stream's row in `heights`. */
export type HeightKey = {
  contractName: string;
  contractAddress: string;
  eventName: string;
};

/**
 * The first block the finalized poller has yet to read for one stream: the
 * block after its stored height, or the rollup's genesis block when the
 * stored height is below it (a stream reset to 0 replays from there). A
 * stream with no row reads as one stored at the genesis block.
 */
export const getFinalizedResumeBlock = async (
  key: HeightKey,
  genesisBlock: bigint,
) => {
  const stored = (await getHeights(key))?.latestFinalizedHeight ?? genesisBlock;
  return stored < genesisBlock ? genesisBlock : stored + 1n;
};

export const setHeight = async ({
  contractName,
  contractAddress,
  eventName,
  height,
}: HeightKey & { height: bigint }) => {
  const now = new Date();
  await db()
    .insert(heightsTable)
    .values({
      contractName,
      contractAddress,
      eventName,
      latestFinalizedHeight: height,
      finalizedHeightLastUpdated: now,
    })
    .onConflictDoUpdate({
      target: [
        heightsTable.contractName,
        heightsTable.contractAddress,
        heightsTable.eventName,
      ],
      set: {
        latestFinalizedHeight: sql<bigint>`greatest(${heightsTable.latestFinalizedHeight}, ${height})`,
        finalizedHeightLastUpdated: now,
      },
    });
};

/** The highest finalized block any stream has stored, or 0 with none. */
export const getMaxFinalizedHeight = async (): Promise<bigint> => {
  const [row] = await db()
    .select({ height: max(heightsTable.latestFinalizedHeight) })
    .from(heightsTable);
  return row?.height ?? 0n;
};

/** The stream's stored row, or undefined when it has none. */
export const getHeights = async ({
  contractName,
  contractAddress,
  eventName,
}: HeightKey): Promise<typeof heightsTable.$inferSelect | undefined> => {
  const [row] = await db()
    .select(getTableColumns(heightsTable))
    .from(heightsTable)
    .where(
      and(
        eq(heightsTable.contractName, contractName),
        eq(heightsTable.contractAddress, contractAddress),
        eq(heightsTable.eventName, eventName),
      ),
    )
    .limit(1);
  return row;
};
