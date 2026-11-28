import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";

export const PAGE_SIZE = 20;
/** A page and the next page's first row, whose number is that page's inclusive `from`. */
export const PAGE_REQUEST = PAGE_SIZE + 1;

/**
 * The next page's `from`; none while `rows` are the previous page's, kept on
 * screen as placeholder data until the requested page loads.
 */
export const nextPageFrom = (
  rows: readonly ChicmozL2CheckpointSummary[] | undefined,
  isPlaceholderData: boolean,
): bigint | undefined =>
  isPlaceholderData ? undefined : rows?.[PAGE_SIZE]?.checkpointNumber;

/** The cursors after a move to page `next`, which is reached only from the page before it. */
export const turnPage = (
  froms: readonly (bigint | undefined)[],
  next: number,
  nextFrom: bigint | undefined,
): readonly (bigint | undefined)[] => {
  const page = froms.length - 1;
  if (next === page + 1 && nextFrom !== undefined) {
    return [...froms, nextFrom];
  }
  if (next < page) {
    return froms.slice(0, next + 1);
  }
  return froms;
};
