import {
  type ChicmozL2Checkpoint,
  type ChicmozL2CheckpointSummary,
  chicmozL2CheckpointSchema,
  chicmozL2CheckpointSummarySchema,
} from "@chicmoz-pkg/types";
import { z } from "zod";
import { aztecExplorer } from "~/service/constants";
import client, { nullIfNotFound, validateResponse } from "./client";

export const CheckpointAPI = {
  /** `null` for a number no canonical block carries. */
  getCheckpoint: (
    checkpointNumber: string,
  ): Promise<ChicmozL2Checkpoint | null> =>
    nullIfNotFound(
      client
        .get(aztecExplorer.getL2Checkpoint(checkpointNumber))
        .then((response) =>
          validateResponse(chicmozL2CheckpointSchema, response.data),
        ),
    ),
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
