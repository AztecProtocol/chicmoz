import { type ChicmozChainInfo, type UiBlockTable } from "@chicmoz-pkg/types";
import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import { Countdown } from "~/components/common";
import { useFirstSeenAt } from "~/hooks/use-first-seen-at";
import { blockStatusToDisplay } from "~/lib/block-status";
import { ageStr, fmtNum, truncateHashString } from "~/lib/utils";
import { DEPLOYMENT_STATUS } from "~/service/constants";

// An archived rollup has a final block, not a live tip.
const isArchived = DEPLOYMENT_STATUS === "archived";

interface Props {
  chainInfo: ChicmozChainInfo | undefined;
  /** Seconds per block the next-block countdown runs. */
  blockSeconds: number;
  finalizedBlock: UiBlockTable | undefined;
  latestBlock: UiBlockTable | undefined;
  provenBlock: UiBlockTable | undefined;
}

const STATUS_LABEL: Record<string, string> = {
  proposed: "proposed · awaiting proof",
  checkpointed: "checkpointed",
  proven: "proven",
  finalized: "finalized",
  orphaned: "orphaned",
  pending: "pending",
  unknown: "unknown",
};

export const HeroTip: FC<Props> = ({
  finalizedBlock,
  latestBlock,
  provenBlock,
  chainInfo,
  blockSeconds,
}) => {
  const firstSeenAt = useFirstSeenAt(latestBlock?.blockHash);
  // A block is built in the slot before the one its checkpoint targets and
  // carries that slot's start, so it is seen up to a slot and an L1 slot
  // before its timestamp: its age runs from whichever came first.
  const latestTs =
    latestBlock?.timestamp !== undefined
      ? Math.min(Number(latestBlock.timestamp), firstSeenAt)
      : firstSeenAt;
  const latestHeight = latestBlock?.height
    ? Number(latestBlock.height)
    : undefined;
  const latestHash = latestBlock?.blockHash;
  const latestStatus = blockStatusToDisplay(
    latestBlock?.nativeStatus,
    !!latestBlock?.orphan,
  );

  const provenHead = [provenBlock, finalizedBlock]
    .filter((block): block is UiBlockTable => block !== undefined)
    .sort((a, b) => Number(b.height) - Number(a.height))[0];

  return (
    <div className="tip">
      <div className="tip-cell accent">
        <span className="rail" />
        <div className="kicker">
          {isArchived ? (
            <>
              Final block<em className="muted">● archived</em>
            </>
          ) : (
            <>
              Latest block<em>● live</em>
            </>
          )}
        </div>
        <div className="hh">
          {latestHeight !== undefined ? (
            <Link
              to="/blocks/$blockNumber"
              params={{ blockNumber: String(latestHeight) }}
            >
              <span className="pfx">#</span>
              {fmtNum(latestHeight)}
            </Link>
          ) : (
            <>
              <span className="pfx">#</span>—
            </>
          )}
        </div>
        <div className="sub">
          <div className="kv-line">
            <span className="k">hash</span>
            <span className="v">
              {latestHash && latestHeight !== undefined ? (
                <Link
                  to="/blocks/$blockNumber"
                  params={{ blockNumber: String(latestHeight) }}
                >
                  {truncateHashString(latestHash, 14, 12)}
                </Link>
              ) : (
                "—"
              )}
            </span>
          </div>
          <div className="kv-line">
            <span className="k">status</span>
            <span className="v">{STATUS_LABEL[latestStatus]}</span>
          </div>
          <div className="kv-line">
            <span className="k">age</span>
            <span className="v">{ageStr(latestTs)}</span>
          </div>
        </div>
      </div>

      <div className="tip-cell">
        <div className="kicker">Proven head</div>
        <div className="count">
          {provenHead?.height !== undefined
            ? `#${fmtNum(Number(provenHead.height))}`
            : "—"}
        </div>
        <div className="delta">
          {provenHead?.height !== undefined && latestHeight !== undefined
            ? `${Math.max(0, latestHeight - Number(provenHead.height))} blocks behind tip`
            : "awaiting proof"}
        </div>
        <div className="sub" style={{ marginTop: 14 }}>
          <div className="kv-line">
            <span className="k">finalized</span>
            <span className="v">
              {finalizedBlock?.height !== undefined
                ? `#${fmtNum(Number(finalizedBlock.height))}`
                : "—"}
            </span>
          </div>
          <div className="kv-line">
            <span className="k">L1 chain</span>
            <span className="v">
              ethereum · id {chainInfo?.l1ChainId ?? "—"}
            </span>
          </div>
        </div>
      </div>

      <div className="tip-cell">
        {isArchived ? (
          <div className="kicker">No new blocks · archived rollup</div>
        ) : (
          <Countdown avgSec={blockSeconds} latestBlockTs={latestTs} />
        )}
      </div>
    </div>
  );
};
