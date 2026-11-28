import {
  type ChicmozL2Checkpoint,
  type ChicmozL2CheckpointSummary,
  chicmozL2CheckpointSchema,
  chicmozL2CheckpointSummarySchema,
} from "@chicmoz-pkg/types";
import { z } from "zod";
import { aztecExplorer } from "~/service/constants";
import client, { isNotFoundError, validateResponse } from "./client";

export const CheckpointAPI = {
  /** `null` for a number no canonical block carries: a failed refetch would keep the checkpoint it last found. */
  getCheckpoint: async (
    checkpointNumber: string,
  ): Promise<ChicmozL2Checkpoint | null> => {
    try {
      const response = await client.get(
        aztecExplorer.getL2Checkpoint(checkpointNumber),
      );
      return validateResponse(chicmozL2CheckpointSchema, response.data);
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  },
  /** Newest first; `from` is the highest number to return, the newest when unset. */
  getCheckpoints: async (
    from: bigint | undefined,
    limit: number,
  ): Promise<ChicmozL2CheckpointSummary[]> => {
    const response = await client.get(aztecExplorer.getL2Checkpoints, {
      params: { from: from?.toString(), limit },
    });
    return validateResponse(
      z.array(chicmozL2CheckpointSummarySchema),
      response.data,
    );
  },
};
