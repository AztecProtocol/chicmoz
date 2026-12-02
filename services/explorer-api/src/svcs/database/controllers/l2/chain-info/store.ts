import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  chicmozChainInfoSchema,
  type ChicmozChainInfo,
} from "@chicmoz-pkg/types";
import { eq, sql } from "drizzle-orm";
import { type AnyPgColumn } from "drizzle-orm/pg-core";
import { logger } from "../../../../../logger.js";
import { l2ChainInfoTable } from "../../../schema/l2/chain-info.js";
import {
  getCurrentRollupVersion,
  observeRollupVersion,
} from "./rollup-version-cache.js";

type ChicmozChainInfoWithTokenMetadata = ChicmozChainInfo & {
  stakingAssetSymbol?: string;
  stakingAssetDecimals?: number;
  feeJuiceSymbol?: string;
  feeJuiceDecimals?: number;
};

const ROLLUP_VALUE_NAMES = {
  epochDuration: "epoch duration",
  slotDuration: "slot duration",
  genesisTime: "genesis time",
} as const;
type RollupValue = keyof typeof ROLLUP_VALUE_NAMES;

// Unchecked on the bus: a value its column or field cannot hold is treated as
// absent.
const validRollupValue = (
  field: RollupValue,
  value: unknown,
): number | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  const parsed = chicmozChainInfoSchema.shape[field].safeParse(value);
  if (!parsed.success || parsed.data === undefined) {
    logger.warn(
      `Ignoring an invalid ${ROLLUP_VALUE_NAMES[field]}: ${String(value)}`,
    );
    return undefined;
  }
  return parsed.data;
};

const storedRollup = {
  epochDuration: l2ChainInfoTable.epochDuration,
  slotDuration: l2ChainInfoTable.slotDuration,
  genesisTime: l2ChainInfoTable.genesisTime,
  rollupVersion: l2ChainInfoTable.rollupVersion,
  rollupAddress: sql<
    string | null
  >`lower(${l2ChainInfoTable.l1ContractAddresses} ->> 'rollupAddress')`,
};

type StoredRollup = {
  epochDuration: number | null;
  slotDuration: number | null;
  genesisTime: number | null;
  rollupVersion: bigint;
  rollupAddress: string | null;
};

const rollupChangedBetween = (before?: StoredRollup, after?: StoredRollup) =>
  (
    ["epochDuration", "slotDuration", "genesisTime", "rollupAddress"] as const
  ).some((key) => (before?.[key] ?? null) !== (after?.[key] ?? null)) ||
  before?.rollupVersion !== after?.rollupVersion;

/**
 * Stores the chain info of the current rollup version. The epoch duration,
 * and the slot duration and genesis time as a pair, belong to one rollup: a
 * message without them keeps the stored ones, unless the rollup version or
 * address changed, which clears them. A message with one of the pair only
 * changes neither.
 *
 * @returns true when any of those three, the rollup version or the rollup
 * address changed, the first row included: cached block and epoch reads show
 * L1 data and times only under the stored rollup.
 */
export async function storeChainInfo(
  chainInfo: ChicmozChainInfo,
): Promise<boolean> {
  const chainInfoWithTokenMetadata =
    chainInfo as ChicmozChainInfoWithTokenMetadata;
  const {
    l2NetworkId,
    l1ChainId,
    rollupVersion,
    l1ContractAddresses,
    protocolContractAddresses,
  } = chainInfo;
  const normalizedRollupVersion = BigInt(rollupVersion);
  const epochDuration = validRollupValue(
    "epochDuration",
    chainInfo.epochDuration,
  );
  const slotDuration = validRollupValue(
    "slotDuration",
    chainInfo.slotDuration,
  );
  const genesisTime = validRollupValue("genesisTime", chainInfo.genesisTime);
  const slotTiming =
    slotDuration === undefined || genesisTime === undefined
      ? undefined
      : { slotDuration, genesisTime };

  const baseValues = {
    l2NetworkId,
    l1ChainId,
    rollupVersion: normalizedRollupVersion,
    l1ContractAddresses,
    protocolContractAddresses,
  };

  const optionalValues = {
    ...(chainInfoWithTokenMetadata.stakingAssetSymbol !== undefined
      ? { stakingAssetSymbol: chainInfoWithTokenMetadata.stakingAssetSymbol }
      : {}),
    ...(chainInfoWithTokenMetadata.stakingAssetDecimals !== undefined
      ? {
          stakingAssetDecimals: chainInfoWithTokenMetadata.stakingAssetDecimals,
        }
      : {}),
    ...(chainInfoWithTokenMetadata.feeJuiceSymbol !== undefined
      ? { feeJuiceSymbol: chainInfoWithTokenMetadata.feeJuiceSymbol }
      : {}),
    ...(chainInfoWithTokenMetadata.feeJuiceDecimals !== undefined
      ? { feeJuiceDecimals: chainInfoWithTokenMetadata.feeJuiceDecimals }
      : {}),
  };

  await observeRollupVersion({
    l2NetworkId,
    rollupVersion: normalizedRollupVersion,
    source: "chain-info",
  });

  const currentRollupVersion = await getCurrentRollupVersion(l2NetworkId);
  if (currentRollupVersion !== normalizedRollupVersion) {
    return false;
  }

  // In the SET, the table's columns hold the stored row, before any of the
  // SET's own assignments.
  const rollupChanged = sql`(${l2ChainInfoTable.rollupVersion} IS DISTINCT FROM excluded.${sql.identifier(l2ChainInfoTable.rollupVersion.name)} OR lower(${l2ChainInfoTable.l1ContractAddresses} ->> 'rollupAddress') IS DISTINCT FROM lower(excluded.${sql.identifier(l2ChainInfoTable.l1ContractAddresses.name)} ->> 'rollupAddress'))`;
  const kept = (column: AnyPgColumn) =>
    sql`CASE WHEN ${rollupChanged} THEN NULL ELSE ${column} END`;

  // The row lock orders concurrent writers, so `before` is the value this
  // write replaces.
  return db().transaction(async (dbTx) => {
    const [before] = await dbTx
      .select(storedRollup)
      .from(l2ChainInfoTable)
      .where(eq(l2ChainInfoTable.l2NetworkId, l2NetworkId))
      .for("update");
    const [after] = await dbTx
      .insert(l2ChainInfoTable)
      // An undefined value inserts the column's default, NULL.
      .values({ ...baseValues, ...optionalValues, epochDuration, ...slotTiming })
      .onConflictDoUpdate({
        target: l2ChainInfoTable.l2NetworkId,
        set: {
          ...baseValues,
          ...optionalValues,
          epochDuration: epochDuration ?? kept(l2ChainInfoTable.epochDuration),
          ...(slotTiming ?? {
            slotDuration: kept(l2ChainInfoTable.slotDuration),
            genesisTime: kept(l2ChainInfoTable.genesisTime),
          }),
          updatedAt: new Date(),
        },
      })
      .returning(storedRollup);
    return rollupChangedBetween(before, after);
  });
}
