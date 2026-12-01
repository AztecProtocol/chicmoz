import { type ChicmozL2EpochSummary } from "@chicmoz-pkg/types";
import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import {
  LoadStateMessage,
  MissingNumberRow,
  Pagination,
  SkeletonRows,
  StatusPill,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useEpochs, useGetCheckpoint } from "~/hooks/api";
import { useNumberPages } from "~/hooks/use-number-pages";
import { blockStatusToDisplay } from "~/lib/block-status";
import { fmtNum } from "~/lib/utils";
import { LOWEST_CHECKPOINT } from "~/pages/checkpoints/paging";
import { PAGE_SIZE, epochNumberOf } from "./paging";

const EpochRow: FC<{ epoch: ChicmozL2EpochSummary }> = ({ epoch }) => (
  <Link
    className="trow epochs-cols"
    to="/epochs/$epochNumber"
    params={{ epochNumber: epoch.epochNumber.toString() }}
  >
    <span className="h">
      <span className="pfx">#</span>
      {fmtNum(epoch.epochNumber)}
    </span>
    <span>
      {fmtNum(epoch.firstSlot)} – {fmtNum(epoch.lastSlot)}
    </span>
    <span className="num">{fmtNum(epoch.checkpointCount)}</span>
    <span className="num">{fmtNum(epoch.blockCount)}</span>
    <span className="num">{fmtNum(epoch.txCount)}</span>
    <span className="status-cell">
      <StatusPill status={blockStatusToDisplay(epoch.status)} />
    </span>
    <span className="num">
      {new Set(epoch.proofs.map((proof) => proof.proverId.toLowerCase())).size}
    </span>
  </Link>
);

export const EpochsPage: FC = () => {
  // No epoch lies below the first checkpoint's.
  const { data: firstCheckpoint } = useGetCheckpoint(
    LOWEST_CHECKPOINT.toString(),
  );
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
    useList: useEpochs,
    size: PAGE_SIZE,
    bottom: BigInt(firstCheckpoint?.epoch ?? 0),
    numberOf: epochNumberOf,
  });

  return (
    <Shell active="epochs">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "epochs", active: true },
        ]}
        comment="/api/l2/epochs · newest first"
      />

      <div className="panel">
        <div className="panel-head">
          <h3>
            Epochs<span className="c">· page {page + 1}</span>
          </h3>
        </div>
        <div className="table-head epochs-cols">
          <div>Epoch</div>
          <div>Slots</div>
          <div className="right">Checkpoints</div>
          <div className="right">Blocks</div>
          <div className="right">Txs</div>
          <div className="right">Status</div>
          <div className="right">Provers</div>
        </div>
        <div>
          {slots?.map(({ number, row }) =>
            row ? (
              <EpochRow key={number.toString()} epoch={row} />
            ) : (
              <MissingNumberRow
                key={number.toString()}
                number={number}
                columns="epochs-cols"
                note="no checkpoint of this epoch is stored"
              />
            ),
          )}
          {isPending && (
            <SkeletonRows count={PAGE_SIZE} colsClass="epochs-cols" cells={7} />
          )}
          {isError && !slots && (
            <LoadStateMessage
              message="couldn't load epochs"
              onRetry={() => void refetch()}
              retrying={isFetching}
            />
          )}
          {isEmpty && <div className="empty-state">no epochs found</div>}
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
