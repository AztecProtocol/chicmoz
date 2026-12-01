import { type ChicmozL2EpochSummary } from "@chicmoz-pkg/types";

export const PAGE_SIZE = 10;

export const epochNumberOf = (row: ChicmozL2EpochSummary) =>
  BigInt(row.epochNumber);
