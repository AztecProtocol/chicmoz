import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { getEarliestRollupBlockNumber } from "../../../network-client/client/index.js";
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
 * block after its stored height, or the rollup's genesis when the stored
 * height is below it (a stream reset to 0 replays from there).
 */
export const getFinalizedResumeBlock = async (key: HeightKey) => {
  const { latestFinalizedHeight } = await getHeights(key);
  const genesisBlock = await getEarliestRollupBlockNumber();
  return latestFinalizedHeight < genesisBlock
    ? genesisBlock
    : latestFinalizedHeight + 1n;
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

export const getHeights = async ({
  contractName,
  contractAddress,
  eventName,
}: HeightKey) => {
  const res = await db()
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
  if (!res.length) {
    const earliestBlockNumber = await getEarliestRollupBlockNumber();
    return {
      // The finalized poller backfills a new event from genesis.
      latestPendingHeight: earliestBlockNumber,
      latestFinalizedHeight: earliestBlockNumber,
    };
  }

  return res[0];
};
