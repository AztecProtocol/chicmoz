import { type ChicmozL2DroppedTx } from "@chicmoz-pkg/types";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { DroppedTxAPI } from "~/api";
import { queryKeyGenerator } from "./utils";

export const useDroppedTxByHash = (
  hash: string,
  enabled = true,
): UseQueryResult<ChicmozL2DroppedTx | null, Error> => {
  return useQuery<ChicmozL2DroppedTx | null, Error>({
    queryKey: queryKeyGenerator.droppedTxByHash(hash),
    queryFn: () => DroppedTxAPI.getDroppedTxByHash(hash),
    enabled: enabled && !!hash,
    retry: false,
  });
};
