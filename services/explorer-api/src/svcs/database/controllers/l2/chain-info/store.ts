import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  chicmozChainInfoSchema,
  type ChicmozChainInfo,
} from "@chicmoz-pkg/types";
import { eq, sql } from "drizzle-orm";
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
  slotTimingRollupAddress: l2ChainInfoTable.slotTimingRollupAddress,
  slotTimingRollupVersion: l2ChainInfoTable.slotTimingRollupVersion,
  rollupVersion: l2ChainInfoTable.rollupVersion,
  rollupAddress: sql<
    string | null
  >`lower(${l2ChainInfoTable.l1ContractAddresses} ->> 'rollupAddress')`,
};

type StoredRollup = {
  epochDuration: number | null;
  slotDuration: number | null;
  genesisTime: number | null;
  slotTimingRollupAddress: string | null;
  slotTimingRollupVersion: bigint | null;
  rollupVersion: bigint;
  rollupAddress: string | null;
};

const rollupChangedBetween = (before?: StoredRollup, after?: StoredRollup) =>
  (
    [
      "epochDuration",
      "slotDuration",
      "genesisTime",
      "slotTimingRollupAddress",
      "slotTimingRollupVersion",
      "rollupAddress",
    ] as const
  ).some((key) => (before?.[key] ?? null) !== (after?.[key] ?? null)) ||
  before?.rollupVersion !== after?.rollupVersion;

/**
 * Stores the chain info of the current rollup version. The epoch duration
 * belongs to one rollup: a message without it keeps the stored one, unless
 * the rollup version or address changed, which clears it. The slot duration
 * and genesis time are stored together, only from a message that carries
 * both, with the rollup they were read for; they are served only while that
 * is the stored rollup, so no writer has to clear them.
 *
 * @returns true when the epoch duration, the slot timing or the rollup it was
 * read for, the rollup version or the rollup address changed, the first row
 * included: cached block and epoch reads show L1 data and times only under
 * the stored rollup.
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
      ? {}
      : {
          slotDuration,
          genesisTime,
          slotTimingRollupAddress:
            l1ContractAddresses.rollupAddress.toLowerCase(),
          slotTimingRollupVersion: normalizedRollupVersion,
        };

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
  const keptEpochDuration = sql`CASE WHEN ${rollupChanged} THEN NULL ELSE ${l2ChainInfoTable.epochDuration} END`;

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
          epochDuration: epochDuration ?? keptEpochDuration,
          ...slotTiming,
          updatedAt: new Date(),
        },
      })
      .returning(storedRollup);
    return rollupChangedBetween(before, after);
  });
}
