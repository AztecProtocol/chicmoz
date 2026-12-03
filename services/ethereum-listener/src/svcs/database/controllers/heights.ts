import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { logger } from "../../../logger.js";
import { getEarliestRollupBlockNumber } from "../../../network-client/client/index.js";
import { heightsTable } from "../schema.js";

export type PartialDbError = {
  code: string;
  detail: string;
};

/** The finalized poller's height of one event stream, stored when a batch ends. */
export const inMemoryHeightTracker = async ({
  contractAddress,
  contractName,
  eventName,
  latestHeight,
}: {
  contractAddress: string;
  contractName: string;
  eventName: string;
  latestHeight: bigint;
}) => {
  const { latestFinalizedHeight: lastProcessedHeight } = await getHeights({
    contractName,
    contractAddress,
    eventName,
    latestHeight,
  });
  let overrideStoreHeight: bigint | undefined;
  const setOverrideStoreHeight = (height: bigint) => {
    overrideStoreHeight = height;
  };

  const genesisBlock = await getEarliestRollupBlockNumber();
  let memoryHeight =
    lastProcessedHeight < genesisBlock ? genesisBlock : lastProcessedHeight;
  const lastProcessedHeightClamped =
    lastProcessedHeight < genesisBlock ? genesisBlock : lastProcessedHeight;
  logger.info(
    `START ${lastProcessedHeightClamped} ✅ ${contractName} ${eventName}`,
  );
  const updateMemory = (newHeight: bigint) => {
    if (newHeight > memoryHeight) {
      memoryHeight = newHeight;
    }
  };
  const getMemoryHeight = () => memoryHeight;

  const updateDb = async () => {
    logger.info(`END   ${memoryHeight} ✅ ${contractName} ${eventName}`);
    await setHeight({
      contractName,
      contractAddress,
      eventName,
      height: overrideStoreHeight ?? memoryHeight,
    });
  };
  const resumeFrom =
    lastProcessedHeight < genesisBlock
      ? genesisBlock
      : lastProcessedHeight + 1n;
  return {
    updateHeight: updateMemory,
    storeHeight: updateDb,
    fromBlock: resumeFrom,
    getMemoryHeight,
    setOverrideStoreHeight,
  };
};

export const setHeight = async ({
  contractName,
  contractAddress,
  eventName,
  height,
}: {
  contractName: string;
  contractAddress: string;
  eventName: string;
  height: bigint;
}) => {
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
  latestHeight: _latestHeight,
}: {
  contractName: string;
  contractAddress: string;
  eventName: string;
  latestHeight: bigint;
}) => {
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
