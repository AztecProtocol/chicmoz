import { isEpochNumberString } from "@chicmoz-pkg/types";
import { Link, useParams } from "@tanstack/react-router";
import { type FC } from "react";
import {
  DetailEmptyState,
  DetailField,
  ProofsTable,
  StatusPill,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useGetEpoch } from "~/hooks/api";
import { blockStatusToDisplay } from "~/lib/block-status";
import { unlistedProofNote } from "~/lib/checkpoint";
import { ageStr, fmtNum, toIsoUtc } from "~/lib/utils";
import {
  CheckpointSummaryHead,
  CheckpointSummaryRows,
} from "~/pages/checkpoints/summary-rows";

const plural = (count: number, noun: string) =>
  `${fmtNum(count)} ${count === 1 ? noun : `${noun}s`}`;

const Time: FC<{ timestamp: number }> = ({ timestamp }) => (
  <>
    {toIsoUtc(timestamp)} <span className="mute">· {ageStr(timestamp)}</span>
  </>
);

const NO_CHECKPOINT = "no checkpoint of this epoch is stored";

export const EpochDetailPage: FC = () => {
  const { epochNumber = "" } = useParams({ strict: false });
  const {
    data: epoch,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useGetEpoch(epochNumber);

  const stubCrumbs = [
    { label: "aztec-scan", to: "/" },
    { label: "epochs", to: "/epochs" },
    { label: `#${epochNumber}`, active: true },
  ];
  if (isLoading) {
    return (
      <DetailEmptyState
        active="epochs"
        crumbs={stubCrumbs}
        comment={`/api/l2/epochs/${epochNumber}`}
        message="loading epoch…"
      />
    );
  }
  if (isError) {
    return (
      <DetailEmptyState
        active="epochs"
        crumbs={stubCrumbs}
        message="couldn't load epoch"
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }
  // The API answers 404 for an epoch whose slots hold no stored checkpoint.
  if (!epoch) {
    return (
      <DetailEmptyState
        active="epochs"
        crumbs={stubCrumbs}
        message={
          isEpochNumberString(epochNumber) ? NO_CHECKPOINT : "epoch not found"
        }
      />
    );
  }

  const number = BigInt(epoch.epochNumber);
  const next = (number + 1n).toString();
  const status = blockStatusToDisplay(epoch.status);
  const checkpointsLabel = plural(epoch.checkpointCount, "checkpoint");
  const blocksLabel = plural(epoch.blockCount, "block");

  return (
    <Shell active="epochs">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "epochs", to: "/epochs" },
          { label: `#${fmtNum(number)}`, active: true },
        ]}
        comment={`/api/l2/epochs/${number.toString()}`}
      />

      <div className="detail-header with-nav">
        <div>
          <div className="kicker">
            Epoch · {ageStr(epoch.lastBlockTimestamp)}
          </div>
          <h1>
            <span className="pfx">#</span>
            {fmtNum(number)}
          </h1>
          <div className="meta-row">
            <StatusPill status={status} />
            <span className="meta-line">
              {checkpointsLabel} · {blocksLabel} · slots{" "}
              {fmtNum(epoch.firstSlot)} – {fmtNum(epoch.lastSlot)}
            </span>
          </div>
        </div>
        <div className="nav-pair">
          {number > 0n && (
            <Link
              to="/epochs/$epochNumber"
              params={{ epochNumber: (number - 1n).toString() }}
            >
              ‹ #{fmtNum(number - 1n)}
            </Link>
          )}
          {epoch.ended && isEpochNumberString(next) && (
            <Link to="/epochs/$epochNumber" params={{ epochNumber: next }}>
              #{fmtNum(number + 1n)} ›
            </Link>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Header<span className="tag">epoch summary</span>
          </h3>
        </div>
        <div className="kv-grid">
          <DetailField label="Number" width="wide">
            #{fmtNum(number)}
          </DetailField>
          <DetailField label="Slots" width="wide">
            {fmtNum(epoch.firstSlot)} – {fmtNum(epoch.lastSlot)}
            <span className="mute">
              {" "}
              · {plural(epoch.epochDuration, "slot")} ·{" "}
              {epoch.ended ? "ended" : "in progress"}
            </span>
          </DetailField>
          <DetailField label="Status" width="wide">
            <StatusPill status={status} />
          </DetailField>
          <DetailField label="Checkpoints" width="wide">
            <Link
              to="/checkpoints/$checkpointNumber"
              params={{ checkpointNumber: epoch.firstCheckpoint.toString() }}
            >
              #{fmtNum(epoch.firstCheckpoint)}
            </Link>
            {" – "}
            <Link
              to="/checkpoints/$checkpointNumber"
              params={{ checkpointNumber: epoch.lastCheckpoint.toString() }}
            >
              #{fmtNum(epoch.lastCheckpoint)}
            </Link>
            <span className="mute"> · {checkpointsLabel}</span>
          </DetailField>
          <DetailField label="Blocks" width="wide">
            <Link
              to="/blocks/$blockNumber"
              params={{ blockNumber: epoch.firstBlock.toString() }}
            >
              #{fmtNum(epoch.firstBlock)}
            </Link>
            {" – "}
            <Link
              to="/blocks/$blockNumber"
              params={{ blockNumber: epoch.lastBlock.toString() }}
            >
              #{fmtNum(epoch.lastBlock)}
            </Link>
            <span className="mute"> · {blocksLabel}</span>
          </DetailField>
          <DetailField label="Transactions" width="wide">
            {fmtNum(epoch.txCount)}
          </DetailField>
          <DetailField label="First block" width="wide">
            <Time timestamp={epoch.firstBlockTimestamp} />
          </DetailField>
          <DetailField label="Last block" width="wide">
            <Time timestamp={epoch.lastBlockTimestamp} />
          </DetailField>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Proofs<span className="tag">finalized on Ethereum</span>
          </h3>
        </div>
        {epoch.proofs.length > 0 ? (
          <ProofsTable proofs={epoch.proofs} />
        ) : (
          <div className="empty-state">
            {unlistedProofNote(status, "epoch") ?? "—"}
          </div>
        )}
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Checkpoints<span className="c">{epoch.checkpoints.length}</span>
          </h3>
        </div>
        {epoch.checkpoints.length > 0 ? (
          <>
            <CheckpointSummaryHead ofOneEpoch />
            <CheckpointSummaryRows checkpoints={epoch.checkpoints} ofOneEpoch />
          </>
        ) : (
          <div className="empty-state">{NO_CHECKPOINT}</div>
        )}
      </div>
    </Shell>
  );
};
