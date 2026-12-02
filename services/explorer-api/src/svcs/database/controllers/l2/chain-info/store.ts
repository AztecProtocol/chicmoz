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
  (before?.epochDuration ?? null) !== (after?.epochDuration ?? null) ||
  (before?.slotDuration ?? null) !== (after?.slotDuration ?? null) ||
  (before?.genesisTime ?? null) !== (after?.genesisTime ?? null) ||
  before?.rollupVersion !== after?.rollupVersion ||
  (before?.rollupAddress ?? null) !== (after?.rollupAddress ?? null);

/**
 * Stores the chain info of the current rollup version. The epoch duration,
 * slot duration and genesis time belong to one rollup: a message without one
 * keeps the stored one, unless the rollup version or address changed, which
 * clears it.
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
  const rollupValues = {
    epochDuration: validRollupValue("epochDuration", chainInfo.epochDuration),
    slotDuration: validRollupValue("slotDuration", chainInfo.slotDuration),
    genesisTime: validRollupValue("genesisTime", chainInfo.genesisTime),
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
      .values({ ...baseValues, ...optionalValues, ...rollupValues })
      .onConflictDoUpdate({
        target: l2ChainInfoTable.l2NetworkId,
        set: {
          ...baseValues,
          ...optionalValues,
          epochDuration:
            rollupValues.epochDuration ?? kept(l2ChainInfoTable.epochDuration),
          slotDuration:
            rollupValues.slotDuration ?? kept(l2ChainInfoTable.slotDuration),
          genesisTime:
            rollupValues.genesisTime ?? kept(l2ChainInfoTable.genesisTime),
          updatedAt: new Date(),
        },
      })
      .returning(storedRollup);
    return rollupChangedBetween(before, after);
  });
}
