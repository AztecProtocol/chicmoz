import { type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import {
  type PageView,
  pageCount,
  pageNumbers,
  pageSlots,
  settleView,
  turnPage,
} from "~/lib/number-pages";

type Options<T> = {
  /** A list hook: at most `limit` rows, highest number first, none above `from` (the newest when undefined). */
  useList: (from: bigint | undefined, limit: number) => UseQueryResult<T[]>;
  size: number;
  /** The lowest number a page can hold; undefined until known, while no page is counted. */
  bottom: bigint | undefined;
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
  const [stored, setView] = useState<PageView>({ page: 0 });
  const head = useList(undefined, size);
  const newest = head.data?.[0];
  const headTop = newest === undefined ? undefined : numberOf(newest);
  // Settled on each answer of the head: the pin belongs to the page shown,
  // not the one asked for, and never lies above the newest row.
  const view =
    head.data === undefined || bottom === undefined
      ? stored
      : settleView(stored, headTop, bottom, size);
  if (view !== stored) {
    setView(view);
  }
  const top = view.page === 0 ? headTop : view.top;
  const totalPages =
    top === undefined || bottom === undefined
      ? undefined
      : pageCount(top, bottom, size);
  const page = totalPages === undefined ? 0 : view.page;
  const numbers =
    top === undefined || bottom === undefined
      ? undefined
      : pageNumbers(top, bottom, size, page);
  // Page 0 is the head request itself.
  const list = useList(page === 0 ? undefined : numbers?.high, size);
  return {
    page,
    totalPages,
    setPage: (next: number) =>
      setView((current) => turnPage(current, next, headTop)),
    slots:
      numbers && list.data
        ? pageSlots(numbers, list.data, numberOf)
        : undefined,
    isEmpty: list.data?.length === 0 && top === undefined,
    // Rows wait for the bottom: until then their page and its count may change.
    isPending: list.isPending || (bottom === undefined && top !== undefined),
    isError: list.isError,
    isFetching: list.isFetching,
    refetch: list.refetch,
  };
};
