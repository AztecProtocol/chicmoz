import { Link } from "@tanstack/react-router";
import { type FC, useState } from "react";
import {
  LoadStateMessage,
  Pagination,
  SkeletonRows,
  StatusPill,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useEpochs } from "~/hooks/api";
import { blockStatusToDisplay } from "~/lib/block-status";
import { fmtNum } from "~/lib/utils";
import { PAGE_REQUEST, PAGE_SIZE, nextPageFrom, turnPage } from "./paging";

export const EpochsPage: FC = () => {
  const [froms, setFroms] = useState<readonly (bigint | undefined)[]>([
    undefined,
  ]);
  const page = froms.length - 1;
  const { data, isPending, isError, isFetching, isPlaceholderData, refetch } =
    useEpochs(froms[page], PAGE_REQUEST);
  const epochs = data?.slice(0, PAGE_SIZE);
  const nextFrom = nextPageFrom(data, isPlaceholderData);

  const onPageChange = (next: number) =>
    setFroms(turnPage(froms, next, nextFrom));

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
          {epochs?.map((epoch) => (
            <Link
              key={epoch.epochNumber}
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
                {
                  new Set(
                    epoch.proofs.map((proof) => proof.proverId.toLowerCase()),
                  ).size
                }
              </span>
            </Link>
          ))}
          {isPending && (
            <SkeletonRows
              count={PAGE_SIZE}
              columns="90px minmax(0,1fr) 90px 70px 70px 112px 70px"
              cells={7}
            />
          )}
          {!isPending && isError && !epochs?.length && (
            <LoadStateMessage
              message="couldn't load epochs"
              onRetry={() => void refetch()}
              retrying={isFetching}
            />
          )}
          {!isPending && !isError && epochs?.length === 0 && (
            <div className="empty-state">no epochs found</div>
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
