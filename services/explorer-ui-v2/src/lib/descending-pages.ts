// Pages of rows numbered highest first, each requested with one row more
// than it shows, which says whether a next page exists.

/** One below the last row shown, not the extra row's number, so a row stored between the two before the click is not skipped. */
export const nextPageFrom = <T>(
  rows: readonly T[] | undefined,
  isPlaceholderData: boolean,
  pageSize: number,
  numberOf: (row: T) => bigint,
): bigint | undefined => {
  const lastShown = rows?.[pageSize - 1];
  return isPlaceholderData ||
    rows?.[pageSize] === undefined ||
    lastShown === undefined
    ? undefined
    : numberOf(lastShown) - 1n;
};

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
