import {
  type ChicmozL2DroppedTx,
  chicmozL2DroppedTxSchema,
} from "@chicmoz-pkg/types";
import { aztecExplorer } from "~/service/constants";
import client, { nullIfNotFound, validateResponse } from "./client";

export const DroppedTxAPI = {
  /** `null` for a tx with no dropped row. */
  getDroppedTxByHash: (hash: string): Promise<ChicmozL2DroppedTx | null> =>
    nullIfNotFound(
      client
        .get(aztecExplorer.getL2DroppedTxByHash(hash))
        .then((response) =>
          validateResponse(chicmozL2DroppedTxSchema, response.data),
        ),
    ),
};
