import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  ChicmozL2TxEffect,
  ChicmozSearchQuery,
  HexString,
  chicmozL2TxEffectSchema,
  chicmozSearchResultsSchema,
  type ChicmozSearchResults,
} from "@chicmoz-pkg/types";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  droppedTx,
  globalVariables,
  header,
  contractInstanceBalance,
  l2Block,
  l2ContractClassRegistered,
  l2ContractInstanceDeployed,
  l2Tx,
  l2TxPublicCallRequest,
  txEffect,
} from "../../schema/index.js";
import { l1L2ValidatorTable } from "../../schema/l1/l2-validator.js";
import { checkpointRollupVersion } from "../l2-checkpoint/get.js";
import { INT8_MAX } from "../l2-checkpoint/matched-block.js";
import { hasEpoch } from "../l2-epoch/get.js";
import { getCurrentRollupVersionNumber } from "./chain-info/rollup-version-cache.js";

const NO_RESULTS: ChicmozSearchResults["results"] = {
  blocks: [],
  txEffects: [],
  droppedTx: [],
  pendingTx: [],
  registeredContractClasses: [],
  contractInstances: [],
  validators: [],
  accounts: [],
  checkpoints: [],
  epochs: [],
};

const getBlockHashesByHeightOrSlot = async (
  blockNumber: bigint,
): Promise<ChicmozSearchResults["results"]["blocks"]> => {
  const currentRollupVersion = await getCurrentRollupVersionNumber();
  const versionFilter = currentRollupVersion !== null
    ? eq(l2Block.version, currentRollupVersion)
    : undefined;
  const blocksByHeight = await db()
    .select({
      hash: l2Block.hash,
      blockNumber: globalVariables.blockNumber,
      slotNumber: globalVariables.slotNumber,
    })
    .from(l2Block)
    .innerJoin(header, eq(l2Block.hash, header.blockHash))
    .innerJoin(globalVariables, eq(header.id, globalVariables.headerId))
    .where(
      and(
        eq(l2Block.height, blockNumber),
        isNull(l2Block.orphan_timestamp),
        versionFilter,
      ),
    )
    .execute();

  const slotNumber = Number(blockNumber);
  const blocksBySlot = Number.isSafeInteger(slotNumber)
    ? await db()
        .select({
          hash: l2Block.hash,
          blockNumber: globalVariables.blockNumber,
          slotNumber: globalVariables.slotNumber,
        })
        .from(l2Block)
        .innerJoin(header, eq(l2Block.hash, header.blockHash))
        .innerJoin(globalVariables, eq(header.id, globalVariables.headerId))
        .where(
          and(
            eq(globalVariables.slotNumber, slotNumber),
            isNull(l2Block.orphan_timestamp),
            versionFilter,
          ),
        )
        .execute()
    : [];

  const uniqueBlocks = new Map(
    [...blocksByHeight, ...blocksBySlot].map((block) => [block.hash, block]),
  );
  if (uniqueBlocks.size === 0) {
    return [];
  }
  return [...uniqueBlocks.values()];
};

/** The number, while a canonical block of the checkpoint pages' rollup version carries it: when its page is found. */
const matchCheckpoint = async (
  checkpointNumber: bigint,
): Promise<ChicmozSearchResults["results"]["checkpoints"]> => {
  const version = await checkpointRollupVersion();
  if (version === null) {
    return [];
  }
  const res = await db()
    .select({ height: l2Block.height })
    .from(l2Block)
    .where(
      and(
        eq(l2Block.version, version),
        eq(l2Block.checkpointNumber, checkpointNumber),
        isNull(l2Block.orphan_timestamp),
      ),
    )
    .limit(1)
    .execute();
  return res.length > 0 ? [{ checkpointNumber }] : [];
};

/** The number, while its epoch page is found. */
const matchEpoch = async (
  epochNumber: bigint,
): Promise<ChicmozSearchResults["results"]["epochs"]> =>
  Number.isSafeInteger(Number(epochNumber)) &&
  (await hasEpoch(epochNumber))
    ? [{ epochNumber: Number(epochNumber) }]
    : [];

const matchBlock = async (
  hash: HexString,
): Promise<ChicmozSearchResults["results"]["blocks"]> => {
  const res = await db()
    .select({
      hash: l2Block.hash,
      blockNumber: globalVariables.blockNumber,
      slotNumber: globalVariables.slotNumber,
    })
    .from(l2Block)
    .innerJoin(header, eq(l2Block.hash, header.blockHash))
    .innerJoin(globalVariables, eq(header.id, globalVariables.headerId))
    .where(eq(l2Block.hash, hash))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ ...res[0] }];
};

const matchTxEffect = async (
  hash: HexString,
): Promise<ChicmozSearchResults["results"]["txEffects"]> => {
  const res = await db()
    .select({
      hash: txEffect.txHash,
    })
    .from(txEffect)
    .where(or(eq(txEffect.txHash, hash), eq(txEffect.txHash, hash)))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ txHash: res[0].hash }];
};

const matchPendingTx = async (
  hash: HexString,
): Promise<ChicmozSearchResults["results"]["pendingTx"]> => {
  const res = await db()
    .select({
      hash: l2Tx.txHash,
    })
    .from(l2Tx)
    .where(or(eq(l2Tx.txHash, hash), eq(l2Tx.txHash, hash)))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ txHash: res[0].hash }];
};

const matchDroppedTx = async (
  hash: HexString,
): Promise<ChicmozSearchResults["results"]["pendingTx"]> => {
  const res = await db()
    .select({
      hash: droppedTx.txHash,
    })
    .from(droppedTx)
    .where(or(eq(droppedTx.txHash, hash), eq(droppedTx.txHash, hash)))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ txHash: res[0].hash }];
};

const matchValidator = async (
  hash: HexString,
): Promise<ChicmozSearchResults["results"]["validators"]> => {
  const res = await db()
    .select({
      attester: l1L2ValidatorTable.attester,
    })
    .from(l1L2ValidatorTable)
    .where(eq(l1L2ValidatorTable.attester, hash))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ validatorAddress: res[0].attester }];
};

const matchAccount = async (
  address: HexString,
): Promise<ChicmozSearchResults["results"]["accounts"]> => {
  const [publicCallRequestSender, txEffectParticipant, pendingTxParticipant, balance] =
    await Promise.all([
      db()
        .select({ address: l2TxPublicCallRequest.msgSender })
        .from(l2TxPublicCallRequest)
        .where(eq(l2TxPublicCallRequest.msgSender, address))
        .limit(1)
        .execute(),
      db()
        .select({ hash: txEffect.txHash })
        .from(txEffect)
        .where(or(eq(txEffect.feePayer, address), eq(txEffect.initiator, address)))
        .limit(1)
        .execute(),
      db()
        .select({ hash: l2Tx.txHash })
        .from(l2Tx)
        .where(or(eq(l2Tx.feePayer, address), eq(l2Tx.initiator, address)))
        .limit(1)
        .execute(),
      db()
        .select({ address: contractInstanceBalance.contractAddress })
        .from(contractInstanceBalance)
        .where(eq(contractInstanceBalance.contractAddress, address))
        .limit(1)
        .execute(),
    ]);

  if (
    publicCallRequestSender.length === 0 &&
    txEffectParticipant.length === 0 &&
    pendingTxParticipant.length === 0 &&
    balance.length === 0
  ) {
    return [];
  }
  return [{ address }];
};

const matchContractClass = async (
  contractClassId: HexString,
): Promise<ChicmozSearchResults["results"]["registeredContractClasses"]> => {
  const res = await db()
    .select({
      contractClassID: l2ContractClassRegistered.contractClassId,
      version: l2ContractClassRegistered.version,
    })
    .from(l2ContractClassRegistered)
    .where(eq(l2ContractClassRegistered.contractClassId, contractClassId))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ contractClassId: res[0].contractClassID, version: res[0].version }];
};

const matchContractInstance = async (
  contractInstanceId: HexString,
): Promise<ChicmozSearchResults["results"]["contractInstances"]> => {
  const res = await db()
    .select({
      address: l2ContractInstanceDeployed.address,
    })
    .from(l2ContractInstanceDeployed)
    .where(eq(l2ContractInstanceDeployed.address, contractInstanceId))
    .execute();
  if (res.length === 0) {
    return [];
  }
  return [{ address: res[0].address }];
};

export const searchPublicLogs = async ({
  frLogEntry,
  index,
}: {
  frLogEntry: string;
  index: number;
}): Promise<ChicmozL2TxEffect["txHash"][]> => {
  const condition = sql`${txEffect.publicLogs}::text LIKE ${
    "%" + frLogEntry + "%"
  }`;
  const res = await db()
    .select({
      hash: txEffect.txHash,
      logs: txEffect.publicLogs,
    })
    .from(txEffect)
    .where(condition)
    .execute();
  if (res.length === 0) {
    return [];
  }
  const parsed = z
    .array(
      z.object({
        hash: chicmozL2TxEffectSchema.shape.txHash,
        logs: chicmozL2TxEffectSchema.shape.publicLogs,
      }),
    )
    .parse(res);
  return parsed
    .filter((txEffect) => {
      return txEffect.logs.some((log) => {
        return log.fields[index] === frLogEntry;
      });
    })
    .map((txEffect) => txEffect.hash);
};

export const search = async (
  query: ChicmozSearchQuery["q"],
): Promise<ChicmozSearchResults> => {
  if (typeof query === "bigint") {
    // No stored number exceeds the int8 columns, and Postgres refuses a
    // parameter that does.
    if (query > INT8_MAX) {
      return { searchPhrase: query.toString(), results: NO_RESULTS };
    }
    const [blocks, checkpoints, epochs] = await Promise.all([
      getBlockHashesByHeightOrSlot(query),
      matchCheckpoint(query),
      matchEpoch(query),
    ]);
    return {
      searchPhrase: query.toString(),
      results: { ...NO_RESULTS, blocks, checkpoints, epochs },
    };
  }
  const [
    blocks,
    txEffects,
    pendingTx,
    droppedTx,
    registeredContractClasses,
    contractInstances,
    validators,
    accounts,
  ] = await Promise.all([
    matchBlock(query),
    matchTxEffect(query),
    matchPendingTx(query),
    matchDroppedTx(query),
    matchContractClass(query),
    matchContractInstance(query),
    matchValidator(query),
    matchAccount(query),
  ]);

  return chicmozSearchResultsSchema.parse({
    searchPhrase: query,
    results: {
      ...NO_RESULTS,
      blocks,
      txEffects,
      pendingTx,
      droppedTx,
      registeredContractClasses,
      contractInstances,
      validators,
      accounts,
    },
  });
};
