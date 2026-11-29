import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";
import { nextPageFrom as nextFrom } from "~/lib/descending-pages";

export { turnPage } from "~/lib/descending-pages";

export const PAGE_SIZE = 20;
export const PAGE_REQUEST = PAGE_SIZE + 1;

export const nextPageFrom = (
  rows: readonly ChicmozL2CheckpointSummary[] | undefined,
  isPlaceholderData: boolean,
): bigint | undefined =>
  nextFrom(rows, isPlaceholderData, PAGE_SIZE, (row) => row.checkpointNumber);
