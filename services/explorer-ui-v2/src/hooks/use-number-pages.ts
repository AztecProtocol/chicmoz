import { type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { pageCount, pageNumbers, pageSlots } from "~/lib/number-pages";

type Options<T> = {
  /** A list hook: at most `limit` rows, highest number first, none above `from` (the newest when undefined). */
  useList: (from: bigint | undefined, limit: number) => UseQueryResult<T[]>;
  size: number;
  /** The lowest number a page can hold. */
  bottom: bigint;
  numberOf: (row: T) => bigint;
};

/**
 * Numbered pages of a list whose rows carry consecutive numbers: the newest
 * row sets the page count, and each page requests its own numbers, so a
 * failed request leaves its page empty with the error, never another page's
 * rows.
 */
export const useNumberPages = <T>({
  useList,
  size,
  bottom,
  numberOf,
}: Options<T>) => {
  const [requestedPage, setPage] = useState(0);
  const head = useList(undefined, size);
  const newest = head.data?.[0];
  const top = newest === undefined ? undefined : numberOf(newest);
  const totalPages =
    top === undefined ? undefined : pageCount(top, bottom, size);
  const page =
    totalPages === undefined ? 0 : Math.min(requestedPage, totalPages - 1);
  const numbers =
    top === undefined ? undefined : pageNumbers(top, bottom, size, page);
  // Page 0 is the head request itself.
  const list = useList(page === 0 ? undefined : numbers?.high, size);
  return {
    page,
    totalPages,
    setPage,
    slots:
      numbers && list.data
        ? pageSlots(numbers, list.data, numberOf)
        : undefined,
    isEmpty: list.data?.length === 0 && top === undefined,
    isPending: list.isPending,
    isError: list.isError,
    isFetching: list.isFetching,
    refetch: list.refetch,
  };
};
