import {
  type ChicmozL2Checkpoint,
  type ChicmozL2CheckpointSummary,
  isCheckpointNumberString,
} from "@chicmoz-pkg/types";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { CheckpointAPI } from "~/api";
import { SLOW_REFETCH_INTERVAL, queryKeyGenerator } from "./utils";

// A checkpoint's L1 proposal, its finality and its proofs arrive after its
// blocks, so its reads are refetched like the block page's.
export const useGetCheckpoint = (
  checkpointNumber: string | undefined,
): UseQueryResult<ChicmozL2Checkpoint | null, Error> => {
  return useQuery<ChicmozL2Checkpoint | null, Error>({
    queryKey: queryKeyGenerator.checkpoint(checkpointNumber ?? ""),
    queryFn: () => CheckpointAPI.getCheckpoint(checkpointNumber ?? ""),
    enabled: isCheckpointNumberString(checkpointNumber ?? ""),
    refetchInterval: SLOW_REFETCH_INTERVAL,
  });
};

/**
 * The epoch of checkpoint 1, the lowest epoch a list holds. It never changes
 * once known, so it is read until then and not again.
 */
export const useFirstCheckpointEpoch = (): number | undefined => {
  const { data } = useQuery<ChicmozL2Checkpoint | null, Error>({
    queryKey: queryKeyGenerator.checkpoint("1"),
    queryFn: () => CheckpointAPI.getCheckpoint("1"),
    staleTime: Infinity,
    refetchInterval: (query) =>
      typeof query.state.data?.epoch === "number"
        ? false
        : SLOW_REFETCH_INTERVAL,
  });
  return data?.epoch ?? undefined;
};

export const useCheckpoints = (
  from: bigint | undefined,
  limit: number,
): UseQueryResult<ChicmozL2CheckpointSummary[], Error> => {
  return useQuery<ChicmozL2CheckpointSummary[], Error>({
    queryKey: queryKeyGenerator.checkpoints(from?.toString(), limit),
    queryFn: () => CheckpointAPI.getCheckpoints(from, limit),
    refetchInterval: SLOW_REFETCH_INTERVAL,
  });
};
