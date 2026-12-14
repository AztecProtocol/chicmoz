import {
  type ChicmozL2PendingL2ToL1Msg,
  type ChicmozL2PendingTx,
  type PublicCallRequest,
  type PublicCallRequestsSummary,
} from "@chicmoz-pkg/types";
import {
  type UseQueryResult,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";
import { type PublicCallFilter, TxAPI } from "~/api";
import {
  DEFAULT_STALE_TIME,
  LIVE_REFETCH_INTERVAL,
  LONG_STALE_TIME,
  answerStaleUnlessNotFound,
  queryKeyGenerator,
  readAnswer,
} from "./utils";

export const usePendingTxs = (): UseQueryResult<
  ChicmozL2PendingTx[],
  Error
> => {
  return useQuery<ChicmozL2PendingTx[], Error>({
    queryKey: queryKeyGenerator.pendingTxs,
    queryFn: () => TxAPI.getPendingTxs(),
    refetchInterval: LIVE_REFETCH_INTERVAL,
  });
};

/** A tx's pending-row lookup, each answer numbered with its read. */
export const pendingTxByHashQuery = (hash: string) =>
  queryOptions({
    queryKey: queryKeyGenerator.pendingTxsByHash(hash),
    queryFn: () => readAnswer(() => TxAPI.getPendingTxsByHash(hash)),
    staleTime: answerStaleUnlessNotFound(DEFAULT_STALE_TIME),
  });

export const usePublicCallRequestsByTxHash = (
  hash: string,
): UseQueryResult<PublicCallRequest[], Error> =>
  useQuery<PublicCallRequest[], Error>({
    queryKey: queryKeyGenerator.publicCallRequestsByTxHash(hash),
    queryFn: () => TxAPI.getPublicCallRequestsByTxHash(hash),
    enabled: !!hash,
    staleTime: LONG_STALE_TIME,
  });

/** One page of calls; the previous page of the same address stays shown while the next loads. */
export const usePublicCallRequests = (
  { by, address }: PublicCallFilter,
  { limit, offset }: { limit: number; offset: number },
  enabled = true,
): UseQueryResult<PublicCallRequest[], Error> => {
  const ofAddress = queryKeyGenerator.publicCallRequestsOf(by, address);
  return useQuery<PublicCallRequest[], Error>({
    queryKey: queryKeyGenerator.publicCallRequests(by, address, limit, offset),
    queryFn: () =>
      TxAPI.getPublicCallRequests({ by, address }, { limit, offset }),
    enabled: enabled && !!address,
    staleTime: LONG_STALE_TIME,
    placeholderData: (previous, previousQuery) =>
      ofAddress.every((part, i) => previousQuery?.queryKey[i] === part)
        ? previous
        : undefined,
  });
};

export const usePublicCallRequestsSummary = ({
  by,
  address,
}: PublicCallFilter): UseQueryResult<PublicCallRequestsSummary, Error> =>
  useQuery<PublicCallRequestsSummary, Error>({
    queryKey: queryKeyGenerator.publicCallRequestsSummary(by, address),
    queryFn: () => TxAPI.getPublicCallRequestsSummary({ by, address }),
    enabled: !!address,
    staleTime: LONG_STALE_TIME,
  });

export const useL2ToL1MsgsByContract = (
  address: string,
): UseQueryResult<ChicmozL2PendingL2ToL1Msg[], Error> =>
  useQuery<ChicmozL2PendingL2ToL1Msg[], Error>({
    queryKey: queryKeyGenerator.l2ToL1MsgsByContract(address),
    queryFn: () => TxAPI.getL2ToL1MsgsByContract(address),
    enabled: !!address,
    staleTime: LONG_STALE_TIME,
  });

export const useL2ToL1MsgsByRecipient = (
  address: string,
): UseQueryResult<ChicmozL2PendingL2ToL1Msg[], Error> =>
  useQuery<ChicmozL2PendingL2ToL1Msg[], Error>({
    queryKey: queryKeyGenerator.l2ToL1MsgsByRecipient(address),
    queryFn: () => TxAPI.getL2ToL1MsgsByRecipient(address),
    enabled: !!address,
    staleTime: LONG_STALE_TIME,
  });
