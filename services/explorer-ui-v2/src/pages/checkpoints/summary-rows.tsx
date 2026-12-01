import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";
import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import { StatusPill } from "~/components/common";
import { blockStatusToDisplay } from "~/lib/block-status";
import { fmtNum } from "~/lib/utils";
import { checkpointColumns } from "./paging";

type Props = {
  checkpoints: readonly ChicmozL2CheckpointSummary[];
  /** Without the epoch column, for a list of one epoch's checkpoints. */
  ofOneEpoch?: boolean;
};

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

export const CheckpointSummaryRow: FC<{
  checkpoint: ChicmozL2CheckpointSummary;
  ofOneEpoch?: boolean;
}> = ({ checkpoint, ofOneEpoch }) => (
  <Link
    className={`trow ${checkpointColumns(ofOneEpoch)}`}
    to="/checkpoints/$checkpointNumber"
    params={{
      checkpointNumber: checkpoint.checkpointNumber.toString(),
    }}
  >
    <span className="h">
      <span className="pfx">#</span>
      {fmtNum(checkpoint.checkpointNumber)}
    </span>
    <span>
      #{fmtNum(checkpoint.firstBlock)} – #{fmtNum(checkpoint.lastBlock)}
    </span>
    <span className="num">{fmtNum(checkpoint.blockCount)}</span>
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
);

export const CheckpointSummaryRows: FC<Props> = ({
  checkpoints,
  ofOneEpoch,
}) => (
  <>
    {checkpoints.map((checkpoint) => (
      <CheckpointSummaryRow
        key={checkpoint.checkpointNumber.toString()}
        checkpoint={checkpoint}
        ofOneEpoch={ofOneEpoch}
      />
    ))}
  </>
);
