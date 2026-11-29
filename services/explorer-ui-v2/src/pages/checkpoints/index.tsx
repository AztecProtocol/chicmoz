import { type FC, useState } from "react";
import {
  LoadStateMessage,
  Pagination,
  SkeletonRows,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useCheckpoints } from "~/hooks/api";
import { PAGE_REQUEST, PAGE_SIZE, nextPageFrom, turnPage } from "./paging";
import { CheckpointSummaryHead, CheckpointSummaryRows } from "./summary-rows";

export const CheckpointsPage: FC = () => {
  const [froms, setFroms] = useState<readonly (bigint | undefined)[]>([
    undefined,
  ]);
  const page = froms.length - 1;
  const { data, isPending, isError, isFetching, isPlaceholderData, refetch } =
    useCheckpoints(froms[page], PAGE_REQUEST);
  const checkpoints = data?.slice(0, PAGE_SIZE);
  const nextFrom = nextPageFrom(data, isPlaceholderData);

  const onPageChange = (next: number) =>
    setFroms(turnPage(froms, next, nextFrom));

  return (
    <Shell active="checkpoints">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "checkpoints", active: true },
        ]}
        comment="/api/l2/checkpoints · newest first"
      />

      <div className="panel">
        <div className="panel-head">
          <h3>
            Checkpoints<span className="c">· page {page + 1}</span>
          </h3>
        </div>
        <CheckpointSummaryHead />
        <div>
          <CheckpointSummaryRows checkpoints={checkpoints ?? []} />
          {isPending && (
            <SkeletonRows
              count={PAGE_SIZE}
              columns="110px minmax(0,1fr) 50px 80px 60px 112px 110px"
              cells={7}
            />
          )}
          {!isPending && isError && !checkpoints?.length && (
            <LoadStateMessage
              message="couldn't load checkpoints"
              onRetry={() => void refetch()}
              retrying={isFetching}
            />
          )}
          {!isPending && !isError && checkpoints?.length === 0 && (
            <div className="empty-state">no checkpoints found</div>
          )}
        </div>
        <Pagination
          page={page}
          hasMore={nextFrom !== undefined}
          onPageChange={onPageChange}
        />
      </div>
    </Shell>
  );
};
