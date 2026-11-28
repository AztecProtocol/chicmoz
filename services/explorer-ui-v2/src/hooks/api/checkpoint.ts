import {
  type ChicmozL2Checkpoint,
  type ChicmozL2CheckpointSummary,
} from "@chicmoz-pkg/types";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { CheckpointAPI } from "~/api";
import { SLOW_REFETCH_INTERVAL, queryKeyGenerator } from "./utils";

// The only form the API accepts; a route parameter arrives here unchecked.
const CHECKPOINT_NUMBER = /^\d{1,19}$/;

// A checkpoint's L1 proposal, its finality and its proofs arrive after its
// blocks, so its reads are refetched like the block page's.
export const useGetCheckpoint = (
  checkpointNumber: string | undefined,
): UseQueryResult<ChicmozL2Checkpoint, Error> => {
  return useQuery<ChicmozL2Checkpoint, Error>({
    queryKey: queryKeyGenerator.checkpoint(checkpointNumber ?? ""),
    queryFn: () => CheckpointAPI.getCheckpoint(checkpointNumber ?? ""),
    enabled: CHECKPOINT_NUMBER.test(checkpointNumber ?? ""),
    refetchInterval: SLOW_REFETCH_INTERVAL,
  });
};

export const useCheckpoints = (
  from: bigint | undefined,
  limit: number,
): UseQueryResult<ChicmozL2CheckpointSummary[], Error> => {
  return useQuery<ChicmozL2CheckpointSummary[], Error>({
    queryKey: queryKeyGenerator.checkpoints(from?.toString(), limit),
    queryFn: () => CheckpointAPI.getCheckpoints(from, limit),
    refetchInterval: SLOW_REFETCH_INTERVAL,
    placeholderData: (previousData) => previousData,
  });
};
