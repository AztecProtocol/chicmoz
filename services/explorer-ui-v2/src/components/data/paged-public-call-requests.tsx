import { type FC } from "react";
import { LoadStateMessage, Pagination } from "~/components/common";
import { type PublicCallPages } from "~/hooks/use-public-call-pages";
import { PublicCallRequestsTable } from "./public-call-requests-table";

type Props = {
  calls: PublicCallPages;
  omitSender?: boolean;
};

/** One page of public calls, or its load state, over the pages control; a failed page keeps the way back. */
export const PagedPublicCallRequests: FC<Props> = ({ calls, omitSender }) => (
  <>
    {calls.isLoading ? (
      <div className="empty-state">loading public calls…</div>
    ) : calls.error ? (
      <LoadStateMessage
        message="couldn't load public calls"
        onRetry={() => void calls.refetch()}
        retrying={calls.isFetching}
      />
    ) : (
      <PublicCallRequestsTable data={calls.rows} omitSender={omitSender} />
    )}
    {calls.pagination && (
      <Pagination {...calls.pagination} label="Public call pages" />
    )}
  </>
);
