import { queryOptions } from "@tanstack/react-query";
import { DroppedTxAPI } from "~/api";
import {
  DEFAULT_STALE_TIME,
  answerStaleUnlessNotFound,
  queryKeyGenerator,
  readAnswer,
} from "./utils";

/** A tx's dropped-row lookup, each answer numbered with its read. */
export const droppedTxByHashQuery = (hash: string) =>
  queryOptions({
    queryKey: queryKeyGenerator.droppedTxByHash(hash),
    queryFn: () => readAnswer(() => DroppedTxAPI.getDroppedTxByHash(hash)),
    staleTime: answerStaleUnlessNotFound(DEFAULT_STALE_TIME),
  });
