import { type FC } from "react";

interface Props {
  page: number;
  totalPages?: number;
  hasMore?: boolean;
  onPageChange: (next: number) => void;
  /** Names the navigation landmark; two controls on one page need two names. */
  label?: string;
}

export const Pagination: FC<Props> = ({
  page,
  totalPages,
  hasMore,
  onPageChange,
  label = "Pages",
}) => {
  const hasTotal = totalPages !== undefined && totalPages > 1;
  const atFirst = page === 0;
  const atLast = hasTotal && page >= totalPages - 1;
  // A known total of one page shows the short form, and has no next page either.
  const canGoNext =
    totalPages !== undefined ? page < totalPages - 1 : (hasMore ?? true);

  if (hasTotal) {
    const start = Math.max(0, Math.min(totalPages - 5, page - 2));
    const visible = Array.from(
      { length: Math.min(5, totalPages) },
      (_, i) => start + i,
    ).filter((n) => n < totalPages);

    return (
      <nav className="pagination" aria-label={label}>
        <div>
          page {page + 1} of {totalPages}
        </div>
        <div className="pages">
          <button
            title="first page"
            aria-label="first page"
            onClick={() => onPageChange(0)}
            disabled={atFirst}
          >
            «
          </button>
          <button
            title="previous page"
            aria-label="previous page"
            onClick={() => onPageChange(Math.max(0, page - 1))}
            disabled={atFirst}
          >
            ‹
          </button>
          {visible.map((n) => (
            <button
              key={n}
              className={page === n ? "on" : ""}
              aria-label={`page ${n + 1}`}
              aria-current={page === n ? "page" : undefined}
              onClick={() => onPageChange(n)}
            >
              {n + 1}
            </button>
          ))}
          <button
            title="next page"
            aria-label="next page"
            onClick={() => onPageChange(Math.min(totalPages - 1, page + 1))}
            disabled={atLast}
          >
            ›
          </button>
          <button
            title="last page"
            aria-label="last page"
            onClick={() => onPageChange(totalPages - 1)}
            disabled={atLast}
          >
            »
          </button>
        </div>
      </nav>
    );
  }

  // Filtered view: no known total, only prev/next navigation.
  return (
    <nav className="pagination" aria-label={label}>
      <div>page {page + 1}</div>
      <div className="pages">
        <button
          title="first page"
          aria-label="first page"
          onClick={() => onPageChange(0)}
          disabled={atFirst}
        >
          «
        </button>
        <button
          title="previous page"
          aria-label="previous page"
          onClick={() => onPageChange(Math.max(0, page - 1))}
          disabled={atFirst}
        >
          ‹
        </button>
        <button
          title="next page"
          aria-label="next page"
          onClick={() => onPageChange(page + 1)}
          disabled={!canGoNext}
        >
          ›
        </button>
        <button title="last page" aria-label="last page" disabled>
          »
        </button>
      </div>
    </nav>
  );
};
