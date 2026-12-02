import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  HexString,
  type PublicCallRequest,
  type PublicCallRequestsSummary,
} from "@chicmoz-pkg/types";
import { asc, count, countDistinct, eq, inArray, sql } from "drizzle-orm";
import { l2TxPublicCallRequest } from "../../../database/schema/l2public-call/index.js";
import { txEffect } from "../../../database/schema/l2block/body.js";

const selectColumns = {
  txHash: l2TxPublicCallRequest.txHash,
  msgSender: l2TxPublicCallRequest.msgSender,
  contractAddress: l2TxPublicCallRequest.contractAddress,
  isStaticCall: l2TxPublicCallRequest.isStaticCall,
  calldataHash: l2TxPublicCallRequest.calldataHash,
  callType: l2TxPublicCallRequest.callType,
  functionSelector: l2TxPublicCallRequest.functionSelector,
  contractName: l2TxPublicCallRequest.contractName,
  functionName: l2TxPublicCallRequest.functionName,
  timestamp: txEffect.txBirthTimestamp,
};

export const getPublicCallRequestsByTxHash = async (
  txHash: HexString,
): Promise<PublicCallRequest[]> => {
  const res = await db()
    .select(selectColumns)
    .from(l2TxPublicCallRequest)
    .leftJoin(txEffect, eq(l2TxPublicCallRequest.txHash, txEffect.txHash))
    .where(eq(l2TxPublicCallRequest.txHash, txHash));

  return res as PublicCallRequest[];
};

export const getPublicCallRequestsByTxHashes = async (
  txHashes: HexString[],
): Promise<Map<HexString, PublicCallRequest[]>> => {
  if (txHashes.length === 0) {
    return new Map();
  }
  const rows = await db()
    .select(selectColumns)
    .from(l2TxPublicCallRequest)
    .leftJoin(txEffect, eq(l2TxPublicCallRequest.txHash, txEffect.txHash))
    .where(inArray(l2TxPublicCallRequest.txHash, txHashes));

  const result = new Map<HexString, PublicCallRequest[]>();
  for (const row of rows) {
    const list = result.get(row.txHash) ?? [];
    list.push(row as PublicCallRequest);
    result.set(row.txHash, list);
  }
  return result;
};

/** The calls to one contract, or the calls one sender made. */
export type PublicCallRequestsFilter = {
  by: "contract" | "sender";
  address: string;
};

const matching = ({ by, address }: PublicCallRequestsFilter) =>
  eq(
    by === "contract"
      ? l2TxPublicCallRequest.contractAddress
      : l2TxPublicCallRequest.msgSender,
    address,
  );

/**
 * Calls of a pending tx (no tx effect, so no time) come first, then the
 * newest tx first. The primary key breaks ties, so the order is total: pages
 * neither repeat nor skip a row while the matching rows and their order stay
 * the same, which a pending tx's effect arriving (it gains a time) breaks too.
 */
export const getPublicCallRequestsPage = async (
  filter: PublicCallRequestsFilter,
  { limit, offset }: { limit: number; offset: number },
): Promise<PublicCallRequest[]> => {
  const res = await db()
    .select(selectColumns)
    .from(l2TxPublicCallRequest)
    .leftJoin(txEffect, eq(l2TxPublicCallRequest.txHash, txEffect.txHash))
    .where(matching(filter))
    .orderBy(
      sql`${txEffect.txBirthTimestamp} DESC NULLS FIRST`,
      asc(l2TxPublicCallRequest.txHash),
      asc(l2TxPublicCallRequest.calldataHash),
    )
    .limit(limit)
    .offset(offset);

  return res as PublicCallRequest[];
};

/** Counted over every row the pages list, not over one page. */
export const getPublicCallRequestsSummary = async (
  filter: PublicCallRequestsFilter,
): Promise<PublicCallRequestsSummary> => {
  const [summary] = await db()
    .select({
      total: count(),
      staticCalls:
        sql<number>`count(*) FILTER (WHERE ${l2TxPublicCallRequest.isStaticCall})`.mapWith(
          Number,
        ),
      distinctContracts: countDistinct(l2TxPublicCallRequest.contractAddress),
      distinctSenders: countDistinct(l2TxPublicCallRequest.msgSender),
    })
    .from(l2TxPublicCallRequest)
    .where(matching(filter));

  return summary;
};
