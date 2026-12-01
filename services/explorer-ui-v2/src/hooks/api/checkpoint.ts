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

// Until a stored proposal matches one of its blocks, a checkpoint's head is
// its highest labelled block, whose epoch can lie above the final one.
const hasFinalEpoch = (checkpoint: ChicmozL2Checkpoint | null | undefined) =>
  typeof checkpoint?.epoch === "number" && !!checkpoint.proposedOnL1;

/**
 * The lowest epoch the epochs list holds: checkpoint 1's; 0 while there is no
 * checkpoint 1, its epoch is not known yet, or it cannot be read; undefined
 * until its first request settles. It is read until a stored proposal fixes
 * that epoch, under a key the chain refresh does not reach: a checkpoint 1
 * proposed again lands in a later epoch, so a kept bottom can only lie below
 * the true one.
 */
export const useFirstCheckpointEpoch = (): bigint | undefined => {
  const { data, isError } = useQuery<ChicmozL2Checkpoint | null, Error>({
    queryKey: queryKeyGenerator.firstCheckpointEpoch,
    queryFn: () => CheckpointAPI.getCheckpoint("1"),
    staleTime: Infinity,
    refetchInterval: (query) =>
      hasFinalEpoch(query.state.data) ? false : SLOW_REFETCH_INTERVAL,
  });
  if (data === undefined) {
    return isError ? 0n : undefined;
  }
  return BigInt(data?.epoch ?? 0);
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
