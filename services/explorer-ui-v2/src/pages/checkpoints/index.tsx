import { Link } from "@tanstack/react-router";
import { type FC, useState } from "react";
import {
  LoadStateMessage,
  Pagination,
  SkeletonRows,
  StatusPill,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useCheckpoints } from "~/hooks/api";
import { blockStatusToDisplay } from "~/lib/block-status";
import { fmtNum } from "~/lib/utils";

const PAGE_SIZE = 20;

export const CheckpointsPage: FC = () => {
  // Page n starts at froms[n]: the API pages by number, so a later page is
  // reached only through the ones before it.
  const [froms, setFroms] = useState<(bigint | undefined)[]>([undefined]);
  const page = froms.length - 1;
  const {
    data: checkpoints,
    isPending,
    isError,
    isFetching,
    refetch,
  } = useCheckpoints(froms[page], PAGE_SIZE);

  const last = checkpoints?.[checkpoints.length - 1];
  const nextFrom =
    checkpoints?.length === PAGE_SIZE && last && last.checkpointNumber > 0n
      ? last.checkpointNumber - 1n
      : undefined;

  const onPageChange = (next: number) => {
    if (next === page + 1 && nextFrom !== undefined) {
      setFroms([...froms, nextFrom]);
    } else if (next < page) {
      setFroms(froms.slice(0, next + 1));
    }
  };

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
        <div className="table-head checkpoints-cols">
          <div>Checkpoint</div>
          <div>Blocks</div>
          <div className="right">Count</div>
          <div className="right">Slot</div>
          <div className="right">Epoch</div>
          <div className="right">Status</div>
          <div className="right">L1 block</div>
        </div>
        <div>
          {checkpoints?.map((checkpoint) => (
            <Link
              key={checkpoint.checkpointNumber.toString()}
              className="trow checkpoints-cols"
              to="/checkpoints/$checkpointNumber"
              params={{
                checkpointNumber: checkpoint.checkpointNumber.toString(),
              }}
            >
              <span className="h">
                <span className="pfx">#</span>
                {checkpoint.checkpointNumber.toString()}
              </span>
              <span>
                #{fmtNum(checkpoint.firstBlock)} – #
                {fmtNum(checkpoint.lastBlock)}
              </span>
              <span className="num">{checkpoint.blockCount}</span>
              <span className="num">{fmtNum(checkpoint.slot)}</span>
              <span className="num">
                {checkpoint.epoch === null ? "—" : fmtNum(checkpoint.epoch)}
              </span>
              <span className="status-cell">
                <StatusPill status={blockStatusToDisplay(checkpoint.status)} />
              </span>
              <span className="age">
                {checkpoint.proposedOnL1
                  ? `#${fmtNum(checkpoint.proposedOnL1.l1BlockNumber)}`
                  : "not on L1 yet"}
              </span>
            </Link>
          ))}
          {isPending && (
            <SkeletonRows
              count={PAGE_SIZE}
              columns="110px minmax(0,1fr) 50px 80px 60px 112px 110px"
              cells={7}
            />
          )}
          {!isPending && isError && !checkpoints && (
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
