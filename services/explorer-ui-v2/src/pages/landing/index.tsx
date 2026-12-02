import { type FC } from "react";
import { TokenEtherscanLink } from "~/components/common";
import { Shell } from "~/components/layout";
import {
  useAverageFees,
  useChainErrors,
  useChainInfo,
  useDroppedTxsLast24h,
  useLatestTableBlocks,
  useLatestTableBlocksByStatus,
  useLatestTableTxEffects,
  usePendingTxs,
  useReorgs,
  useTotalContracts,
  useTotalContractsLast24h,
  useTotalTxEffects,
  useTotalTxEffectsLast24h,
} from "~/hooks/api";
import { useArrivedKeys } from "~/hooks/use-arrived-keys";
import { blockRhythm, msPerBlock } from "~/lib/block-time";
import { fmtNum, formatFees, getFeeJuiceSymbol } from "~/lib/utils";
import { ChainInfoBand } from "./chain-info-band";
import { HeroTip } from "./hero-tip";
import { LatestLists } from "./latest-lists";

export const Landing: FC = () => {
  const {
    data: tableBlocks,
    isPending: blocksLoading,
    isFetching: blocksFetching,
    dataUpdatedAt: blocksObservedAt,
  } = useLatestTableBlocks();
  const { data: provenBlocks } = useLatestTableBlocksByStatus("proven");
  const { data: finalizedBlocks } = useLatestTableBlocksByStatus("finalized");
  const {
    data: tableTxs,
    isPending: txsLoading,
    isFetching: txsFetching,
  } = useLatestTableTxEffects();
  const { data: pendingTxs } = usePendingTxs();
  const { data: droppedTxs24h } = useDroppedTxsLast24h();
  const { data: reorgs } = useReorgs();
  const { data: chainErrors } = useChainErrors();
  const { data: chainInfo } = useChainInfo();

  const { data: totalTxEffects } = useTotalTxEffects();
  const { data: txEffects24h } = useTotalTxEffectsLast24h();
  const { data: totalContracts } = useTotalContracts();
  const { data: contracts24h } = useTotalContractsLast24h();
  const { data: averageFees } = useAverageFees();

  const blockRows = (tableBlocks ?? []).slice(0, 10);
  const txRows = (tableTxs ?? []).slice(0, 10);
  const newBlocks = useArrivedKeys(
    blockRows.map((block) => block.blockHash),
    { fetching: blocksFetching },
  );
  const newTxs = useArrivedKeys(
    txRows.map((tx) => tx.txHash),
    { fetching: txsFetching },
  );
  const latestBlock = blockRows.find((block) => !block.orphan);
  const rhythm = blockRhythm(tableBlocks ?? []);
  const avgBlockMs = msPerBlock(tableBlocks ?? []);
  const provenBlock = provenBlocks?.[0];
  const finalizedBlock = finalizedBlocks?.[0];
  const feeJuiceDecimals = chainInfo?.feeJuiceDecimals ?? 18;
  const feeJuiceSymbol = getFeeJuiceSymbol(chainInfo?.feeJuiceSymbol);
  const feeJuiceAddress = chainInfo?.l1ContractAddresses?.feeJuiceAddress;

  return (
    <Shell>
      <HeroTip
        finalizedBlock={finalizedBlock}
        latestBlock={latestBlock}
        listedHashes={(tableBlocks ?? []).map((block) => block.blockHash)}
        provenBlock={provenBlock}
        chainInfo={chainInfo}
        rhythm={rhythm}
        observedAt={blocksObservedAt}
      />

      <div className="stats-strip">
        <div className="sc">
          <div className="lbl">Total tx-effects</div>
          <div className="val">{fmtNum(totalTxEffects)}</div>
          <div className="sub">
            <em>+{fmtNum(txEffects24h)}</em> last 24h
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Total contracts</div>
          <div className="val">{fmtNum(totalContracts)}</div>
          <div className="sub">
            <em>+{fmtNum(contracts24h)}</em> last 24h
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Avg fees</div>
          <div className="val">
            {formatFees(averageFees, feeJuiceDecimals)}
            <TokenEtherscanLink
              symbol={feeJuiceSymbol}
              address={feeJuiceAddress}
              className="u"
            />
          </div>
          <div className="sub">last 100 blocks</div>
        </div>
        <div className="sc">
          <div className="lbl">Pending mempool</div>
          <div className="val">
            {fmtNum(pendingTxs?.length ?? 0)}
            <span className="u">txs</span>
          </div>
          <div className="sub">waiting for inclusion</div>
        </div>
      </div>

      <LatestLists
        blocks={blockRows}
        txs={txRows}
        newBlocks={newBlocks}
        newTxs={newTxs}
        feeJuiceDecimals={feeJuiceDecimals}
        feeJuiceSymbol={feeJuiceSymbol}
        isLoadingBlocks={blocksLoading}
        isLoadingTxs={txsLoading}
      />

      <ChainInfoBand
        chainInfo={chainInfo}
        pendingTxs={pendingTxs}
        reorgs={reorgs}
        chainErrors={chainErrors}
        avgBlockMs={avgBlockMs}
        droppedTxs24h={droppedTxs24h}
      />
    </Shell>
  );
};
