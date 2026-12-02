import { type UiBlockTable, type UiTxEffectTable } from "@chicmoz-pkg/types";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FC, type KeyboardEvent, type MouseEvent } from "react";
import {
  HashCell,
  HiddenUnit,
  SkeletonRows,
  StatusPill,
} from "~/components/common";
import { blockStatusToDisplay } from "~/lib/block-status";
import { ageStr, fmtNum, formatFees } from "~/lib/utils";

interface Props {
  blocks: UiBlockTable[];
  txs: UiTxEffectTable[];
  /** Block hashes and tx hashes that just arrived. */
  newBlocks: ReadonlySet<string>;
  newTxs: ReadonlySet<string>;
  feeJuiceDecimals: number;
  feeJuiceSymbol: string;
  isLoadingBlocks?: boolean;
  isLoadingTxs?: boolean;
}

interface LatestTxRowProps {
  tx: UiTxEffectTable;
  feeJuiceDecimals: number;
  feeJuiceSymbol: string;
  isNew: boolean;
}

const isFromInteractiveElement = (target: EventTarget): boolean =>
  target instanceof Element && Boolean(target.closest("a, button"));

const LatestTxRow: FC<LatestTxRowProps> = ({
  tx,
  feeJuiceDecimals,
  feeJuiceSymbol,
  isNew,
}) => {
  const navigate = useNavigate();
  const ts = Number(tx.timestamp);

  const navigateToTx = (): void => {
    void navigate({
      to: "/tx-effects/$hash",
      params: { hash: tx.txHash },
    });
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (isFromInteractiveElement(event.target)) {
      return;
    }
    navigateToTx();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isFromInteractiveElement(event.target)) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      navigateToTx();
    }
  };

  return (
    <div
      className={isNew ? "row row-tx new" : "row row-tx"}
      role="link"
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      <HashCell value={tx.txHash} />
      <span className="num">#{fmtNum(Number(tx.blockNumber))}</span>
      <span className="num">
        {formatFees(tx.transactionFee, feeJuiceDecimals)}
        <HiddenUnit unit={feeJuiceSymbol} />
      </span>
      <span className="age">{ageStr(ts)}</span>
    </div>
  );
};

export const LatestLists: FC<Props> = ({
  blocks,
  txs,
  newBlocks,
  newTxs,
  feeJuiceDecimals,
  feeJuiceSymbol,
  isLoadingBlocks,
  isLoadingTxs,
}) => (
  <div className="split">
    <div className="panel">
      <div className="panel-head">
        <h3>
          Latest blocks<span className="count">· last {blocks.length}</span>
        </h3>
        <Link to="/blocks" className="view-all">
          all blocks
        </Link>
      </div>
      <div className="row-head block-cols">
        <div>Height</div>
        <div>Hash</div>
        <div style={{ textAlign: "right" }}>Txs</div>
        <div style={{ textAlign: "right" }}>Status</div>
        <div style={{ textAlign: "right" }}>Age</div>
      </div>
      <div className="rows">
        {isLoadingBlocks && blocks.length === 0 && (
          <SkeletonRows count={10} colsClass="row-block" cells={5} />
        )}
        {blocks.map((b) => {
          const status = blockStatusToDisplay(b.nativeStatus, b.orphan);
          const ts = Number(b.timestamp);
          return (
            <Link
              key={b.blockHash}
              className={
                newBlocks.has(b.blockHash)
                  ? "row row-block new"
                  : "row row-block"
              }
              to="/blocks/$blockNumber"
              params={{ blockNumber: String(b.height) }}
            >
              <span className="h">
                <span className="pfx">#</span>
                {fmtNum(Number(b.height))}
              </span>
              <HashCell value={b.blockHash} />
              <span className="num">{b.txEffectsLength}</span>
              <span className="status-cell">
                <StatusPill status={status} />
              </span>
              <span className="age">{ageStr(ts)}</span>
            </Link>
          );
        })}
        {!isLoadingBlocks && blocks.length === 0 && (
          <div className="empty-state">waiting for blocks…</div>
        )}
      </div>
    </div>

    <div className="panel">
      <div className="panel-head">
        <h3>
          Latest tx-effects<span className="count">· last {txs.length}</span>
        </h3>
        <Link to="/tx-effects" className="view-all">
          all txs
        </Link>
      </div>
      <div className="row-head tx-cols">
        <div>Tx hash</div>
        <div style={{ textAlign: "right" }}>Block</div>
        <div style={{ textAlign: "right" }}>Fee ({feeJuiceSymbol})</div>
        <div style={{ textAlign: "right" }}>Age</div>
      </div>
      <div className="rows">
        {isLoadingTxs && txs.length === 0 && (
          <SkeletonRows count={10} colsClass="row-tx" cells={4} />
        )}
        {txs.map((t) => (
          <LatestTxRow
            key={t.txHash}
            tx={t}
            feeJuiceDecimals={feeJuiceDecimals}
            feeJuiceSymbol={feeJuiceSymbol}
            isNew={newTxs.has(t.txHash)}
          />
        ))}
        {!isLoadingTxs && txs.length === 0 && (
          <div className="empty-state">waiting for transactions…</div>
        )}
      </div>
    </div>
  </div>
);
