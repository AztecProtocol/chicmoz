/**
 * Search values as the text in the URL. The router's default parses each
 * value as JSON, which makes "0" a number, "null" null, and a decimal past
 * 2^53 a number without its last digits.
 */
export const parseSearch = (searchStr: string): Record<string, string> =>
  Object.fromEntries(new URLSearchParams(searchStr));

export const stringifySearch = (search: Record<string, unknown>): string => {
  const searchStr = new URLSearchParams(
    Object.entries(search).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, String(value)]],
    ),
  ).toString();
  return searchStr ? `?${searchStr}` : "";
};
