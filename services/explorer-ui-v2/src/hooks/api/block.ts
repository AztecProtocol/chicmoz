import {
  type ChicmozL2BlockLight,
  type ChicmozReorg,
  type UiBlockTable,
  type UiBlockStatusFilter,
} from "@chicmoz-pkg/types";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { BlockAPI } from "~/api";
import {
  LIVE_REFETCH_INTERVAL,
  REFETCH_INTERVAL,
  SLOW_REFETCH_INTERVAL,
  queryKeyGenerator,
  staleUnlessNotFound,
} from "./utils";

export const useLatestBlock = (): UseQueryResult<
  ChicmozL2BlockLight,
  Error
> => {
  return useQuery<ChicmozL2BlockLight, Error>({
    queryKey: queryKeyGenerator.latestBlock,
    queryFn: BlockAPI.getLatestBlock,
    // The tip moves every few seconds, so it polls more often; the WS
    // listener will usually invalidate the cache before the interval fires.
    refetchInterval: LIVE_REFETCH_INTERVAL,
  });
};

export const useGetBlockByIdentifier = (
  heightOrHash: string,
): UseQueryResult<ChicmozL2BlockLight | null, Error> => {
  return useQuery<ChicmozL2BlockLight | null, Error>({
    queryKey: queryKeyGenerator.blockByHeight(heightOrHash),
    queryFn: () =>
      heightOrHash.startsWith("0x")
        ? BlockAPI.getBlockByHash(heightOrHash)
        : BlockAPI.getBlockByHeight(heightOrHash),
    enabled: !!heightOrHash,
    // Cached so walking next/prev is instant; frames refresh it, but none
    // announces a catch-up block, which can orphan it or fill its txs.
    refetchInterval: SLOW_REFETCH_INTERVAL,
    staleTime: staleUnlessNotFound(5 * 60_000),
  });
};

export const useLatestTableBlocks = (): UseQueryResult<
  UiBlockTable[],
  Error
> => {
  return useQuery<UiBlockTable[], Error>({
    queryKey: queryKeyGenerator.latestTableBlocks,
    queryFn: () => BlockAPI.getLatestTableBlocks(),
    refetchInterval: REFETCH_INTERVAL,
    // A hidden tab stops polling; the latest-block clock catches up on return.
    refetchOnWindowFocus: true,
  });
};

export const useLatestTableBlocksByStatus = (
  status: UiBlockStatusFilter,
): UseQueryResult<UiBlockTable[], Error> => {
  return useQuery<UiBlockTable[], Error>({
    queryKey: queryKeyGenerator.latestTableBlocksByStatus(status),
    queryFn: () =>
      BlockAPI.getLatestTableBlocksByHeightRange(undefined, undefined, status),
    refetchInterval: REFETCH_INTERVAL,
  });
};

export const useBlocksByNativeStatus = (): UseQueryResult<
  ChicmozL2BlockLight[],
  Error
> => {
  return useQuery<ChicmozL2BlockLight[], Error>({
    queryKey: queryKeyGenerator.blocksByNativeStatus,
    queryFn: () => BlockAPI.getBlocksByNativeStatus(),
    refetchInterval: SLOW_REFETCH_INTERVAL,
  });
};

export const useOrphanedBlocksLimited = (): UseQueryResult<
  ChicmozL2BlockLight[],
  Error
> => {
  return useQuery<ChicmozL2BlockLight[], Error>({
    queryKey: queryKeyGenerator.orphanedBlocks,
    queryFn: () => BlockAPI.getOrphanedBlocksLimited(),
    retry: false,
  });
};

export const useReorgs = (): UseQueryResult<ChicmozReorg[], Error> => {
  return useQuery<ChicmozReorg[], Error>({
    queryKey: queryKeyGenerator.reorgs,
    queryFn: async () => {
      try {
        return await BlockAPI.getReorgs();
      } catch {
        return [];
      }
    },
    retry: false,
  });
};

export const usePaginatedTableBlocks = (
  page = 0,
  pageSize = 20,
  status?: UiBlockStatusFilter,
): UseQueryResult<UiBlockTable[], Error> => {
  return useQuery<UiBlockTable[], Error>({
    queryKey: queryKeyGenerator.paginatedTableBlocks(page, pageSize, status),
    queryFn: async () => {
      const latestHeight = await BlockAPI.getLatestHeight();
      const endHeight = status
        ? latestHeight - page * pageSize + 1
        : latestHeight - page * pageSize;
      const startHeight = status
        ? undefined
        : Math.max(1, endHeight - pageSize + 1);
      if (endHeight < 1) {
        return [];
      }
      return BlockAPI.getLatestTableBlocksByHeightRange(
        startHeight,
        endHeight + 1,
        status,
      );
    },
    placeholderData: (previousData) => previousData,
    staleTime: 30_000,
  });
};
