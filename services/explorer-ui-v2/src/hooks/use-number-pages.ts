import { type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import {
  type PageView,
  pageCount,
  pageNumbers,
  pageSlots,
  turnPage,
} from "~/lib/number-pages";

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
 * rows. A later page keeps its numbers while new rows arrive (see turnPage).
 */
export const useNumberPages = <T>({
  useList,
  size,
  bottom,
  numberOf,
}: Options<T>) => {
  const [view, setView] = useState<PageView>({ page: 0 });
  const head = useList(undefined, size);
  const newest = head.data?.[0];
  const headTop = newest === undefined ? undefined : numberOf(newest);
  const top = view.page === 0 ? headTop : (view.top ?? headTop);
  const totalPages =
    top === undefined ? undefined : pageCount(top, bottom, size);
  const page =
    totalPages === undefined ? 0 : Math.min(view.page, totalPages - 1);
  const numbers =
    top === undefined ? undefined : pageNumbers(top, bottom, size, page);
  // Page 0 is the head request itself.
  const list = useList(page === 0 ? undefined : numbers?.high, size);
  return {
    page,
    totalPages,
    setPage: (next: number) => setView(turnPage(view, next, headTop)),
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
