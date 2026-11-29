import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";
import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import { StatusPill } from "~/components/common";
import { blockStatusToDisplay } from "~/lib/block-status";
import { fmtNum } from "~/lib/utils";

type Props = {
  checkpoints: readonly ChicmozL2CheckpointSummary[];
  /** Without the epoch column, for a list of one epoch's checkpoints. */
  ofOneEpoch?: boolean;
};

const checkpointColumns = (ofOneEpoch: boolean | undefined) =>
  ofOneEpoch ? "epoch-checkpoint-cols" : "checkpoints-cols";

export const CheckpointSummaryHead: FC<Pick<Props, "ofOneEpoch">> = ({
  ofOneEpoch,
}) => (
  <div className={`table-head ${checkpointColumns(ofOneEpoch)}`}>
    <div>Checkpoint</div>
    <div>Blocks</div>
    <div className="right">Count</div>
    <div className="right">Slot</div>
    {!ofOneEpoch && <div className="right">Epoch</div>}
    <div className="right">Status</div>
    <div className="right">L1 block</div>
  </div>
);

/** One row per checkpoint, each a link to its page. */
export const CheckpointSummaryRows: FC<Props> = ({
  checkpoints,
  ofOneEpoch,
}) => (
  <>
    {checkpoints.map((checkpoint) => (
      <Link
        key={checkpoint.checkpointNumber.toString()}
        className={`trow ${checkpointColumns(ofOneEpoch)}`}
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
          #{fmtNum(checkpoint.firstBlock)} – #{fmtNum(checkpoint.lastBlock)}
        </span>
        <span className="num">{checkpoint.blockCount}</span>
        <span className="num">{fmtNum(checkpoint.slot)}</span>
        {!ofOneEpoch && (
          // The row is a link, so the epoch is plain text here.
          <span className="num">
            {checkpoint.epoch === null ? "—" : fmtNum(checkpoint.epoch)}
          </span>
        )}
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
  </>
);
