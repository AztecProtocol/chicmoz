import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";

export const PAGE_SIZE = 20;
/** A page and one row more, which says whether a next page exists. */
export const PAGE_REQUEST = PAGE_SIZE + 1;

/**
 * The next page's inclusive `from`: one below the last row shown, not the
 * extra row's number, so a checkpoint stored between the two before the click
 * is not skipped. None without an extra row, and none while `rows` are the
 * previous page's, kept on screen as placeholder data until the requested page
 * loads.
 */
export const nextPageFrom = (
  rows: readonly ChicmozL2CheckpointSummary[] | undefined,
  isPlaceholderData: boolean,
): bigint | undefined => {
  const lastShown = rows?.[PAGE_SIZE - 1];
  return isPlaceholderData || rows?.[PAGE_SIZE] === undefined || !lastShown
    ? undefined
    : lastShown.checkpointNumber - 1n;
};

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
