import {
  PUBLIC_CALL_REQUESTS_PAGING,
  type PublicCallRequest,
  type PublicCallRequestsSummary,
} from "@chicmoz-pkg/types";
import { useState } from "react";
import { type PublicCallFilter } from "~/api";
import {
  usePublicCallRequests,
  usePublicCallRequestsSummary,
} from "~/hooks/api";

export const PUBLIC_CALLS_PAGE_SIZE = 20;

// The API refuses an offset above its cap, so no page may start past it.
const MAX_PAGES =
  Math.floor(PUBLIC_CALL_REQUESTS_PAGING.maxOffset / PUBLIC_CALLS_PAGE_SIZE) +
  1;

/**
 * What the list shows: rows only once a page has answered (so "no calls"
 * means an empty answer), and the previous page's rows, marked, while the
 * page asked for loads.
 */
export type PublicCallsView =
  | { kind: "waiting" }
  | { kind: "failed" }
  | { kind: "rows"; rows: PublicCallRequest[]; previous: boolean };

/**
 * Numbered pages of one address's public calls. The summary counts the pages
 * and gives the figures over all calls; each page asks for its own rows, and
 * only while `listed` (its tab is open). The page held belongs to its address,
 * so another address starts at the first page, and it follows the last page
 * when the total shrinks past it.
 */
export const usePublicCallPages = (
  by: PublicCallFilter["by"],
  address: string,
  { listed }: { listed: boolean },
) => {
  const [held, setHeld] = useState({ address, page: 0 });
  const summary = usePublicCallRequestsSummary({ by, address });
  const asked = held.address === address ? held.page : 0;

  // A count stands only while the summary's latest request succeeded: after a
  // failure TanStack keeps the older answer beside the error, and that answer
  // must not pass for the current count.
  const count = summary.isSuccess ? summary.data : undefined;
  const totalPages =
    count &&
    Math.min(
      MAX_PAGES,
      Math.max(1, Math.ceil(count.total / PUBLIC_CALLS_PAGE_SIZE)),
    );
  const page = Math.min(asked, (totalPages ?? MAX_PAGES) - 1);
  if (held.address !== address || held.page !== page) {
    setHeld({ address, page });
  }

  const list = usePublicCallRequests(
    { by, address },
    { limit: PUBLIC_CALLS_PAGE_SIZE, offset: page * PUBLIC_CALLS_PAGE_SIZE },
    listed,
  );
  // Rows of the page asked for, not the previous page's kept on screen while it loads.
  const ownRows = list.isPlaceholderData ? undefined : list.data;
  const hasMore =
    ownRows?.length === PUBLIC_CALLS_PAGE_SIZE && page < MAX_PAGES - 1;
  // Without a count, a later page always keeps the way back, and a full page
  // offers the next once the summary has answered or failed at least once.
  const shown =
    totalPages !== undefined
      ? totalPages > 1
      : page > 0 || (hasMore && summary.isFetched);

  const view: PublicCallsView = list.isError
    ? { kind: "failed" }
    : list.data === undefined ||
        (list.isPlaceholderData && list.data.length === 0)
      ? { kind: "waiting" }
      : { kind: "rows", rows: list.data, previous: list.isPlaceholderData };

  return {
    view,
    retry: () => void list.refetch(),
    retrying: list.isFetching,
    /** A summary figure, or a mark for one not known: "…" asked, "—" failed. */
    figure: (
      pick: (summary: PublicCallRequestsSummary) => number,
      format: (value: number) => string = String,
    ) =>
      count
        ? format(pick(count))
        : summary.isFetching || summary.isPending
          ? "…"
          : "—",
    pagination: shown
      ? {
          page,
          totalPages,
          hasMore,
          onPageChange: (next: number) =>
            setHeld({ address, page: Math.min(next, MAX_PAGES - 1) }),
        }
      : undefined,
  };
};

export type PublicCallPages = ReturnType<typeof usePublicCallPages>;
