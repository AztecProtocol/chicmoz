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
import { useEpochs, useFirstCheckpointEpoch } from "~/hooks/api";
import { useNumberPages } from "~/hooks/use-number-pages";
import { blockStatusToDisplay } from "~/lib/block-status";
import {
  type EpochClose,
  epochCloseOf,
  proofLagShort,
  proofLagText,
} from "~/lib/proof-lag";
import { fmtNum } from "~/lib/utils";
import { PAGE_SIZE, epochNumberOf } from "./paging";

const epochCols = (withLag: boolean) =>
  withLag ? "epochs-cols with-lag" : "epochs-cols";

// Short in the cell; the epoch page's phrase for assistive technology and on hover.
const LagCell: FC<{
  timestamp: number | undefined;
  close: EpochClose | null;
}> = ({ timestamp, close }) => {
  const full = close ? proofLagText(timestamp, close) : "—";
  if (!close || full === "—") {
    return <span className="num">—</span>;
  }
  return (
    <span className="num">
      {/* The title on the hidden span only: on the cell it would describe it twice. */}
      <span aria-hidden="true" title={full}>
        {proofLagShort(timestamp, close)}
      </span>
      <span className="sr-only">{full}</span>
    </span>
  );
};

const EpochRow: FC<{ epoch: ChicmozL2EpochSummary; withLag: boolean }> = ({
  epoch,
  withLag,
}) => {
  const close = epochCloseOf(epoch);
  const provers = new Set(
    epoch.proofs.map((proof) => proof.proverId.toLowerCase()),
  ).size;
  return (
    <Link
      className={`trow ${epochCols(withLag)}`}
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
      <span className="num">{provers}</span>
      {withLag && <LagCell timestamp={epoch.fullProofTimestamp} close={close} />}
    </Link>
  );
};

export const EpochsPage: FC = () => {
  // No epoch lies below the first checkpoint's.
  const bottom = useFirstCheckpointEpoch();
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
    bottom,
    numberOf: epochNumberOf,
  });
  // The API gives every epoch's close once the rollup's slot timing is known.
  const withLag =
    slots?.some(({ row }) => row?.endTimestamp !== undefined) ?? false;
  const cols = epochCols(withLag);

  return (
    <Shell active="epochs">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "epochs", active: true },
        ]}
      />

      <div className="panel">
        <div className="panel-head">
          <h3>
            Epochs<span className="c">· page {page + 1}</span>
          </h3>
        </div>
        <div className={`table-head ${cols}`}>
          <div>Epoch</div>
          <div>Slots</div>
          <div className="right">Checkpoints</div>
          <div className="right">Blocks</div>
          <div className="right">Txs</div>
          <div className="right">Status</div>
          <div className="right">Provers</div>
          {withLag && <div className="right">Proof lag</div>}
        </div>
        <div>
          {slots?.map(({ number, row }) =>
            row ? (
              <EpochRow key={number.toString()} epoch={row} withLag={withLag} />
            ) : (
              <MissingNumberRow
                key={number.toString()}
                number={number}
                columns={cols}
                note="no checkpoint of this epoch is stored"
              />
            ),
          )}
          {isPending && (
            <SkeletonRows
              count={PAGE_SIZE}
              colsClass={cols}
              cells={withLag ? 8 : 7}
            />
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
