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

// Unchecked on the bus: a value the column cannot hold is treated as absent.
const validEpochDuration = (value: unknown): number | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  const parsed = chicmozChainInfoSchema.shape.epochDuration.safeParse(value);
  if (!parsed.success || parsed.data === undefined) {
    logger.warn(`Ignoring an invalid epoch duration: ${String(value)}`);
    return undefined;
  }
  return parsed.data;
};

const storedRollup = {
  epochDuration: l2ChainInfoTable.epochDuration,
  rollupVersion: l2ChainInfoTable.rollupVersion,
  rollupAddress: sql<
    string | null
  >`lower(${l2ChainInfoTable.l1ContractAddresses} ->> 'rollupAddress')`,
};

type StoredRollup = {
  epochDuration: number | null;
  rollupVersion: bigint;
  rollupAddress: string | null;
};

const rollupChangedBetween = (before?: StoredRollup, after?: StoredRollup) =>
  (before?.epochDuration ?? null) !== (after?.epochDuration ?? null) ||
  before?.rollupVersion !== after?.rollupVersion ||
  (before?.rollupAddress ?? null) !== (after?.rollupAddress ?? null);

/**
 * Stores the chain info of the current rollup version. The epoch duration
 * belongs to one rollup: a message without it keeps the stored one, unless
 * the rollup version or address changed, which clears it.
 *
 * @returns true when the stored epoch duration, rollup version or rollup
 * address changed, the first row included: cached block reads show L1 data
 * only under the stored rollup.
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
  const epochDuration = validEpochDuration(chainInfo.epochDuration);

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
      .values({
        ...baseValues,
        ...optionalValues,
        ...(epochDuration === undefined ? {} : { epochDuration }),
      })
      .onConflictDoUpdate({
        target: l2ChainInfoTable.l2NetworkId,
        set: {
          ...baseValues,
          ...optionalValues,
          epochDuration: epochDuration ?? keptEpochDuration,
          updatedAt: new Date(),
        },
      })
      .returning(storedRollup);
    return rollupChangedBetween(before, after);
  });
}
