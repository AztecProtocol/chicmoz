import {
  type ChicmozL2Epoch,
  type ChicmozL2EpochSummary,
  chicmozL2EpochSchema,
  chicmozL2EpochSummarySchema,
} from "@chicmoz-pkg/types";
import { z } from "zod";
import { aztecExplorer } from "~/service/constants";
import client, { nullIfNotFound, validateResponse } from "./client";

export const EpochAPI = {
  /** `null` for an epoch the API does not list. */
  getEpoch: (epochNumber: string): Promise<ChicmozL2Epoch | null> =>
    nullIfNotFound(
      client
        .get(aztecExplorer.getL2Epoch(epochNumber))
        .then((response) =>
          validateResponse(chicmozL2EpochSchema, response.data),
        ),
    ),
  /** Newest first; `from` is the highest number to return, the newest when unset. */
  getEpochs: async (
    from: bigint | undefined,
    limit: number,
  ): Promise<ChicmozL2EpochSummary[]> => {
    const response = await client.get(aztecExplorer.getL2Epochs, {
      params: { from: from?.toString(), limit },
    });
    return validateResponse(
      z.array(chicmozL2EpochSummarySchema),
      response.data,
    );
  },
};
