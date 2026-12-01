import { type FC } from "react";
import {
  LoadStateMessage,
  MissingNumberRow,
  Pagination,
  SkeletonRows,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useCheckpoints } from "~/hooks/api";
import { useNumberPages } from "~/hooks/use-number-pages";
import {
  LOWEST_CHECKPOINT,
  PAGE_SIZE,
  checkpointColumns,
  checkpointNumberOf,
} from "./paging";
import { CheckpointSummaryHead, CheckpointSummaryRow } from "./summary-rows";

export const CheckpointsPage: FC = () => {
  const {
    page,
    totalPages,
    setPage,
    slots,
    isEmpty,
    isPending,
    isError,
    isFetching,
    refetch,
  } = useNumberPages({
    useList: useCheckpoints,
    size: PAGE_SIZE,
    bottom: LOWEST_CHECKPOINT,
    numberOf: checkpointNumberOf,
  });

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
          {slots?.map(({ number, row }) =>
            row ? (
              <CheckpointSummaryRow key={number.toString()} checkpoint={row} />
            ) : (
              <MissingNumberRow
                key={number.toString()}
                number={number}
                columns={checkpointColumns(false)}
                note="no stored block carries this checkpoint number"
              />
            ),
          )}
          {isPending && (
            <SkeletonRows
              count={PAGE_SIZE}
              colsClass={checkpointColumns(false)}
              cells={7}
            />
          )}
          {isError && !slots && (
            <LoadStateMessage
              message="couldn't load checkpoints"
              onRetry={() => void refetch()}
              retrying={isFetching}
            />
          )}
          {isEmpty && <div className="empty-state">no checkpoints found</div>}
        </div>
        <Pagination
          page={page}
          totalPages={totalPages}
          hasMore={false}
          onPageChange={setPage}
        />
      </div>
    </Shell>
  );
};
