import {
  type ChicmozL2PendingL2ToL1Msg,
  type ChicmozL2PendingTx,
  type PublicCallRequest,
  type PublicCallRequestsSummary,
  chicmozL2PendingTxSchema,
  pendingL2ToL1MsgSchema,
  publicCallRequestSchema,
  publicCallRequestsSummarySchema,
} from "@chicmoz-pkg/types";
import { z } from "zod";
import { aztecExplorer } from "~/service/constants";
import client, { isNotFoundError, validateResponse } from "./client";

/** The public calls to one contract, or the ones one sender made. */
export type PublicCallFilter = { by: "contract" | "sender"; address: string };

const addressParam = ({ by, address }: PublicCallFilter) =>
  by === "contract" ? { contractAddress: address } : { senderAddress: address };

export const TxAPI = {
  getPendingTxs: async (): Promise<ChicmozL2PendingTx[]> => {
    const response = await client.get(aztecExplorer.getL2PendingTxs);
    return validateResponse(z.array(chicmozL2PendingTxSchema), response.data);
  },
  /** `null` for a tx with no pending row: a failed refetch would keep the row it last found. */
  getPendingTxsByHash: async (
    hash: string,
  ): Promise<ChicmozL2PendingTx | null> => {
    try {
      const response = await client.get(
        aztecExplorer.getL2PendingTxsByHash(hash),
      );
      return validateResponse(chicmozL2PendingTxSchema, response.data);
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  },

  getPublicCallRequestsByTxHash: async (
    txHash: string,
  ): Promise<PublicCallRequest[]> => {
    const response = await client.get(
      aztecExplorer.getL2PublicCallRequestsByTxHash(txHash),
    );
    return validateResponse(z.array(publicCallRequestSchema), response.data);
  },
  /** Calls of pending txs first, then the newest tx first. */
  getPublicCallRequests: async (
    filter: PublicCallFilter,
    page: { limit: number; offset: number },
  ): Promise<PublicCallRequest[]> => {
    const response = await client.get(aztecExplorer.getL2PublicCallRequests, {
      params: { ...addressParam(filter), ...page },
    });
    return validateResponse(z.array(publicCallRequestSchema), response.data);
  },
  /** Figures over all of the filter's calls, not one page. */
  getPublicCallRequestsSummary: async (
    filter: PublicCallFilter,
  ): Promise<PublicCallRequestsSummary> => {
    const response = await client.get(
      aztecExplorer.getL2PublicCallRequestsSummary,
      { params: addressParam(filter) },
    );
    return validateResponse(publicCallRequestsSummarySchema, response.data);
  },

  getL2ToL1MsgsByContract: async (
    address: string,
  ): Promise<ChicmozL2PendingL2ToL1Msg[]> => {
    const response = await client.get(
      aztecExplorer.getL2ToL1MsgsByContract(address),
    );
    return validateResponse(z.array(pendingL2ToL1MsgSchema), response.data);
  },
  getL2ToL1MsgsByRecipient: async (
    address: string,
  ): Promise<ChicmozL2PendingL2ToL1Msg[]> => {
    const response = await client.get(
      aztecExplorer.getL2ToL1MsgsByRecipient(address),
    );
    return validateResponse(z.array(pendingL2ToL1MsgSchema), response.data);
  },
};
