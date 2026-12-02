import {
  PUBLIC_CALL_REQUESTS_PAGING,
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
 * Numbered pages of one address's public calls. The summary counts the pages
 * and gives the figures over all calls; each page asks for its own rows, and
 * only while `listed` (its tab is open). The page held belongs to its address,
 * so another address starts at the first page, and a page past the last (the
 * total shrank) shows the last one.
 */
export const usePublicCallPages = (
  by: PublicCallFilter["by"],
  address: string,
  { listed }: { listed: boolean },
) => {
  const [held, setHeld] = useState({ address, page: 0 });
  const summary = usePublicCallRequestsSummary({ by, address });
  const total = summary.data?.total;
  const totalPages =
    total === undefined
      ? undefined
      : Math.min(
          MAX_PAGES,
          Math.max(1, Math.ceil(total / PUBLIC_CALLS_PAGE_SIZE)),
        );
  const asked = held.address === address ? held.page : 0;
  const page = Math.min(asked, (totalPages ?? MAX_PAGES) - 1);
  const list = usePublicCallRequests(
    { by, address },
    { limit: PUBLIC_CALLS_PAGE_SIZE, offset: page * PUBLIC_CALLS_PAGE_SIZE },
    listed,
  );
  // Rows of the page asked for, not the previous page's kept on screen while it loads.
  const ownRows = list.isPlaceholderData ? undefined : list.data;
  const hasMore =
    ownRows?.length === PUBLIC_CALLS_PAGE_SIZE && page < MAX_PAGES - 1;
  // Without a summary, a full page is the only sign that another follows;
  // a later page that failed still needs the way back.
  const shown =
    totalPages === undefined
      ? summary.isError && (page > 0 || hasMore)
      : totalPages > 1;

  return {
    rows: list.data,
    isLoading: list.isLoading,
    error: list.error,
    isFetching: list.isFetching,
    refetch: list.refetch,
    /** A summary figure, or a mark for one not known: "…" loading, "—" failed. */
    figure: (
      pick: (summary: PublicCallRequestsSummary) => number,
      format: (value: number) => string = String,
    ) =>
      summary.data ? format(pick(summary.data)) : summary.isError ? "—" : "…",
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
