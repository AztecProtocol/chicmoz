import { useState } from "react";
import { type PublicCallFilter } from "~/api";
import {
  usePublicCallRequests,
  usePublicCallRequestsSummary,
} from "~/hooks/api";

export const PUBLIC_CALLS_PAGE_SIZE = 20;

/**
 * Numbered pages of one address's public calls. The summary counts the pages
 * and gives the figures over all calls; each page asks for its own rows. The
 * page held belongs to its address, so another address starts at the first
 * page, and a page past the last (the total shrank) shows the last one.
 */
export const usePublicCallPages = (
  by: PublicCallFilter["by"],
  address: string,
) => {
  const [held, setHeld] = useState({ address, page: 0 });
  const summary = usePublicCallRequestsSummary({ by, address });
  const total = summary.data?.total;
  const totalPages =
    total === undefined
      ? undefined
      : Math.max(1, Math.ceil(total / PUBLIC_CALLS_PAGE_SIZE));
  const asked = held.address === address ? held.page : 0;
  const page =
    totalPages === undefined ? asked : Math.min(asked, totalPages - 1);
  const list = usePublicCallRequests(
    { by, address },
    { limit: PUBLIC_CALLS_PAGE_SIZE, offset: page * PUBLIC_CALLS_PAGE_SIZE },
  );
  const rows = list.data;
  // Without a summary, a full page is the only sign that another follows.
  const shown =
    totalPages === undefined
      ? summary.isError && (page > 0 || rows?.length === PUBLIC_CALLS_PAGE_SIZE)
      : totalPages > 1;

  return {
    rows,
    summary: summary.data,
    isLoading: list.isLoading,
    error: list.error,
    pagination: shown
      ? {
          page,
          totalPages,
          hasMore: rows?.length === PUBLIC_CALLS_PAGE_SIZE,
          onPageChange: (next: number) => setHeld({ address, page: next }),
        }
      : undefined,
  };
};
