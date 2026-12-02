import { type FC } from "react";
import { LoadStateMessage, Pagination } from "~/components/common";
import { type PublicCallPages } from "~/hooks/use-public-call-pages";
import { PublicCallRequestsTable } from "./public-call-requests-table";

type Props = {
  calls: PublicCallPages;
  omitSender?: boolean;
};

/** One page of public calls, or its load state, over the pages control; a failed page keeps the way back. */
export const PagedPublicCallRequests: FC<Props> = ({ calls, omitSender }) => {
  const { view } = calls;
  return (
    <>
      {view.kind === "failed" ? (
        <LoadStateMessage
          message="couldn't load public calls"
          onRetry={calls.retry}
          retrying={calls.retrying}
        />
      ) : view.kind === "rows" ? (
        <div
          className={view.previous ? "rows-previous" : undefined}
          aria-busy={view.previous}
        >
          <PublicCallRequestsTable data={view.rows} omitSender={omitSender} />
        </div>
      ) : (
        <div className="empty-state">loading public calls…</div>
      )}
      {calls.pagination && (
        <Pagination {...calls.pagination} label="Public call pages" />
      )}
    </>
  );
};
