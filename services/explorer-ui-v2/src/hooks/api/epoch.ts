import {
  type ChicmozL2Epoch,
  type ChicmozL2EpochSummary,
  isEpochNumberString,
} from "@chicmoz-pkg/types";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { EpochAPI } from "~/api";
import { SLOW_REFETCH_INTERVAL, queryKeyGenerator } from "./utils";

// An epoch gains checkpoints, proposals and proofs after its first blocks,
// so its reads are refetched like the checkpoint pages'.
export const useGetEpoch = (
  epochNumber: string | undefined,
): UseQueryResult<ChicmozL2Epoch | null, Error> => {
  return useQuery<ChicmozL2Epoch | null, Error>({
    queryKey: queryKeyGenerator.epoch(epochNumber ?? ""),
    queryFn: () => EpochAPI.getEpoch(epochNumber ?? ""),
    enabled: isEpochNumberString(epochNumber ?? ""),
    refetchInterval: SLOW_REFETCH_INTERVAL,
  });
};

export const useEpochs = (
  from: bigint | undefined,
  limit: number,
): UseQueryResult<ChicmozL2EpochSummary[], Error> => {
  return useQuery<ChicmozL2EpochSummary[], Error>({
    queryKey: queryKeyGenerator.epochs(from?.toString(), limit),
    queryFn: () => EpochAPI.getEpochs(from, limit),
    refetchInterval: SLOW_REFETCH_INTERVAL,
    placeholderData: (previousData) => previousData,
  });
};
