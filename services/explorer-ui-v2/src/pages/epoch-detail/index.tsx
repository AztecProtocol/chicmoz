import {
  CHECKPOINT_PROOFS_MAX,
  type ChicmozL2Epoch,
  isEpochNumberString,
} from "@chicmoz-pkg/types";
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
import {
  type EpochClose,
  epochCloseOf,
  proofLag,
  proofLagText,
} from "~/lib/proof-lag";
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

// "17 listed · last one 22m 4s after close": the listed proofs, partial ones
// included, and the latest one's lag while it is after the close. At the cap
// the API lists the earliest, so the latest is not among them.
const listedNote = (
  proofs: ChicmozL2Epoch["proofs"],
  close: EpochClose,
): string | null => {
  const last = proofs[proofs.length - 1];
  if (!last) {
    return null;
  }
  if (proofs.length >= CHECKPOINT_PROOFS_MAX) {
    return `${fmtNum(CHECKPOINT_PROOFS_MAX)}+ listed`;
  }
  const count = fmtNum(proofs.length);
  const lag = proofLag(last.l1BlockTimestamp, close);
  return lag && lag.ms > 0
    ? `${count} listed · last one ${lag.duration} after close`
    : `${count} listed`;
};

const CloseFields: FC<{
  epoch: ChicmozL2Epoch;
  close: EpochClose;
  closed: boolean;
}> = ({ epoch, close, closed }) => {
  const note = listedNote(epoch.proofs, close);
  return (
    <>
      <DetailField label={closed ? "Closed" : "Closes"} width="wide">
        {closed ? (
          <Time timestamp={close.endTimestamp} />
        ) : (
          toIsoUtc(close.endTimestamp)
        )}
      </DetailField>
      <DetailField
        label="First proof to reach the last checkpoint"
        width="wide"
      >
        {proofLagText(epoch.fullProofTimestamp, close)}
        {note && <span className="mute"> · {note}</span>}
      </DetailField>
    </>
  );
};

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
  const close = epochCloseOf(epoch);
  // By the clock once the close is known: a block of a later slot can be
  // stored well after it. `ended` still decides whether a next epoch exists.
  const closed = close ? close.endTimestamp <= Date.now() : epoch.ended;

  return (
    <Shell active="epochs">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "epochs", to: "/epochs" },
          { label: `#${fmtNum(number)}`, active: true },
        ]}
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
              {closed ? "ended" : "in progress"}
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
          {close && <CloseFields epoch={epoch} close={close} closed={closed} />}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Proofs<span className="tag">finalized on Ethereum</span>
          </h3>
        </div>
        {epoch.proofs.length > 0 ? (
          <ProofsTable proofs={epoch.proofs} close={close} />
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
