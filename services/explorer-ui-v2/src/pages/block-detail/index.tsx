import { type ChicmozL2BlockLight } from "@chicmoz-pkg/types";
import { Link, useParams } from "@tanstack/react-router";
import { type FC, useState } from "react";
import { isNotFoundError } from "~/api/client";
import {
  AddressEtherscanLink,
  DetailEmptyState,
  DetailField,
  EtherscanResourceLink,
  HashCell,
  HiddenUnit,
  StatusPill,
  TokenEtherscanLink,
  TxEtherscanLink,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import {
  useChainInfo,
  useGetBlockByIdentifier,
  useGetCheckpoint,
  useGetTableTxEffectsByBlockHeight,
} from "~/hooks/api";
import { blockStatusToDisplay } from "~/lib/block-status";
import {
  checkpointPositionLabel,
  l1FinalityLabel,
  unlistedProofNote,
} from "~/lib/checkpoint";
import {
  ageStr,
  fmtNum,
  formatFees,
  getFeeJuiceSymbol,
  toIsoUtc,
  truncateHashString,
} from "~/lib/utils";

type Tab = "txs" | "roots" | "contracts";

const CheckpointPosition: FC<{
  block: ChicmozL2BlockLight;
  blockCount: number | undefined;
  linked: boolean;
}> = ({ block, blockCount, linked }) => {
  const { checkpointNumber, indexWithinCheckpoint } = block;
  if (checkpointNumber === null || checkpointNumber === undefined) {
    return <span className="mute">not known</span>;
  }
  const label = checkpointPositionLabel(
    checkpointNumber,
    indexWithinCheckpoint,
    blockCount,
  );
  if (!linked) {
    return <>{label}</>;
  }
  return (
    <Link
      to="/checkpoints/$checkpointNumber"
      params={{ checkpointNumber: checkpointNumber.toString() }}
    >
      {label}
    </Link>
  );
};

/** The route's block parameter as a crumb: a height as `#n`, anything else as typed, shortened when long. */
const blockParamLabel = (param: string): string =>
  /^\d+$/.test(param) ? `#${param}` : truncateHashString(param, 8, 6);

export const BlockDetailPage: FC = () => {
  const { blockNumber = "" } = useParams({ strict: false });
  const [tab, setTab] = useState<Tab>("txs");

  const {
    data: block,
    isLoading,
    isError,
    error,
    isFetching,
    refetch,
  } = useGetBlockByIdentifier(blockNumber);
  const { data: chainInfo } = useChainInfo();
  const height = block?.height ? Number(block.height) : undefined;
  const { data: txs } = useGetTableTxEffectsByBlockHeight(
    block?.height !== undefined ? block.height : undefined,
  );
  // Both stay false until the chain info names the current rollup.
  const isOldRollup =
    block !== undefined &&
    chainInfo?.rollupVersion !== undefined &&
    BigInt(block.header.globalVariables.version) !== chainInfo.rollupVersion;
  const isCurrentRollup =
    block !== undefined &&
    chainInfo?.rollupVersion !== undefined &&
    BigInt(block.header.globalVariables.version) === chainInfo.rollupVersion;
  // The checkpoint routes serve the current rollup's checkpoints, and an
  // orphaned block's number may now name another branch's checkpoint.
  const linkedCheckpoint =
    block?.checkpointNumber !== null &&
    block?.checkpointNumber !== undefined &&
    !block.orphan &&
    isCurrentRollup
      ? block.checkpointNumber
      : undefined;
  // Only the checkpoint's own list says how many blocks it holds and whether
  // this block is one of them.
  const { data: checkpoint } = useGetCheckpoint(linkedCheckpoint?.toString());

  const stubCrumbs = [
    { label: "aztec-scan", to: "/" },
    { label: "blocks", to: "/blocks" },
    { label: blockParamLabel(blockNumber), active: true },
  ];
  if (isLoading) {
    return (
      <DetailEmptyState
        active="blocks"
        crumbs={stubCrumbs}
        message="loading block…"
      />
    );
  }
  if (isError && !isNotFoundError(error)) {
    return (
      <DetailEmptyState
        active="blocks"
        crumbs={stubCrumbs}
        message="couldn't load block"
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }
  if (!block) {
    return (
      <DetailEmptyState
        active="blocks"
        crumbs={stubCrumbs}
        message="block not found"
      />
    );
  }

  const status = blockStatusToDisplay(block.nativeStatus, !!block.orphan);
  const ts = Number(block.header.globalVariables.timestamp);
  const feeJuiceDecimals = chainInfo?.feeJuiceDecimals ?? 18;
  const feeJuiceSymbol = getFeeJuiceSymbol(chainInfo?.feeJuiceSymbol);
  const feeJuiceAddress = chainInfo?.l1ContractAddresses?.feeJuiceAddress;
  const totalFees = formatFees(block.header.totalFees, feeJuiceDecimals);
  const totalManaUsed = block.header.totalManaUsed?.toString?.() ?? "0";
  const txCount = block.body.txEffects.length;
  // The body says which txs this block holds; the height read, the canonical
  // block's, only adds their fees. A tx's effect moves to the block that
  // mines it again, so an orphaned body keeps only the rest: its positions
  // are not their indexes, and a fee by hash can be the later block's.
  const orphaned = !!block.orphan;
  // A height opens whatever the current rollup's chain holds there now: the
  // parent only of a canonical block of that rollup. An orphan's parent may be
  // off the chain or never stored, and the page cannot tell which.
  const linkedParentHeight =
    height !== undefined && height > 0 && !orphaned && isCurrentRollup
      ? height - 1
      : undefined;
  const neighbourName = (n: number) =>
    orphaned ? `height #${fmtNum(n)} on the chain` : undefined;
  const feeByTxHash = new Map(txs?.map((t) => [t.txHash, t.transactionFee]));
  const l1Anchor = block.proposedOnL1 ?? block.proofVerifiedOnL1;
  const blockRollupVersion = BigInt(block.header.globalVariables.version);
  // The listing is the whole checkpoint only once its L1 proposal fixes the
  // last block and its indexes run 0..n-1; one that puts this block at another
  // index than this block's response is out of step with it.
  const checkpointBlockCount =
    checkpoint?.proposedOnL1 &&
    checkpoint.blocks.some(
      ({ hash, indexWithinCheckpoint }) =>
        hash === block.hash &&
        indexWithinCheckpoint === block.indexWithinCheckpoint,
    ) &&
    checkpoint.blocks.every((b, i) => b.indexWithinCheckpoint === i)
      ? checkpoint.blockCount
      : undefined;
  const proofNote =
    !block.proofVerifiedOnL1 &&
    block.checkpointNumber !== null &&
    block.checkpointNumber !== undefined
      ? unlistedProofNote(status, "block")
      : undefined;
  // The block shows its checkpoint's earliest finalized proof; the
  // checkpoint lists the others up to a cap, so the link neither counts
  // them nor promises all of them.
  const checkpointHasOtherProofs =
    !!block.proofVerifiedOnL1 &&
    !!checkpoint?.proposedOnL1 &&
    checkpoint.proofs.length > 1;

  return (
    <Shell active="blocks">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "blocks", to: "/blocks" },
          { label: `#${fmtNum(height)}`, active: true },
        ]}
      />

      <div className="detail-header with-nav">
        <div>
          <div className="kicker">Block · {ageStr(ts)}</div>
          <h1>
            <span className="pfx">#</span>
            {fmtNum(height)}
          </h1>
          <div className="meta-row">
            <StatusPill status={status} />
            {isOldRollup && (
              <span
                className="rollup-tag"
                title={`Current rollup version is ${chainInfo.rollupVersion.toString()}`}
              >
                old rollup
              </span>
            )}
            <span className="meta-line">
              {txCount} txs · {totalFees} {feeJuiceSymbol}
            </span>
          </div>
          <div className="hash">{block.hash}</div>
        </div>
        <div className="nav-pair">
          {height !== undefined && height > 0 && (
            <Link
              to="/blocks/$blockNumber"
              params={{ blockNumber: String(height - 1) }}
              title={neighbourName(height - 1)}
              aria-label={neighbourName(height - 1)}
            >
              ‹ #{fmtNum(height - 1)}
            </Link>
          )}
          {height !== undefined && (
            <Link
              to="/blocks/$blockNumber"
              params={{ blockNumber: String(height + 1) }}
              title={neighbourName(height + 1)}
              aria-label={neighbourName(height + 1)}
            >
              #{fmtNum(height + 1)} ›
            </Link>
          )}
        </div>
      </div>

      <div className="stats-strip">
        <div className="sc">
          <div className="lbl">Tx count</div>
          <div className="val">{txCount}</div>
        </div>
        <div className="sc">
          <div className="lbl">Total fees</div>
          <div className="val">
            {totalFees}
            <TokenEtherscanLink
              symbol={feeJuiceSymbol}
              address={feeJuiceAddress}
              className="u"
            />
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Mana used</div>
          <div className="val">{fmtNum(totalManaUsed)}</div>
        </div>
        <div className="sc">
          <div className="lbl">L1 block</div>
          <div className="val">
            {block.proposedOnL1?.l1BlockNumber !== undefined
              ? `#${fmtNum(Number(block.proposedOnL1.l1BlockNumber))}`
              : "—"}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Age</div>
          <div className="val">{ageStr(ts).replace(" ago", "")}</div>
        </div>
      </div>

      <div className="split">
        <div className="panel">
          <div className="panel-head">
            <h3>
              Header<span className="tag">block summary</span>
            </h3>
          </div>
          <div className="kv-grid">
            <DetailField label="Height" width="wide">
              #{fmtNum(height)}
            </DetailField>
            <DetailField label="Hash" width="wide">
              {block.hash}
            </DetailField>
            <DetailField label="Parent archive" width="wide">
              {linkedParentHeight !== undefined ? (
                <Link
                  to="/blocks/$blockNumber"
                  params={{ blockNumber: String(linkedParentHeight) }}
                >
                  {block.header.lastArchive.root}
                </Link>
              ) : (
                block.header.lastArchive.root
              )}
            </DetailField>
            <DetailField label="Archive root" width="wide">
              {block.archive.root}
            </DetailField>
            <DetailField label="Timestamp" width="wide">
              {toIsoUtc(ts)} <span className="mute">· {ageStr(ts)}</span>
            </DetailField>
            <DetailField label="Status" width="wide">
              <StatusPill status={status} />
            </DetailField>
            <DetailField label="Slot" width="wide">
              {fmtNum(block.header.globalVariables.slotNumber)}
            </DetailField>
            <DetailField label="Checkpoint" width="wide">
              <CheckpointPosition
                block={block}
                blockCount={checkpointBlockCount}
                linked={linkedCheckpoint !== undefined}
              />
            </DetailField>
            {isOldRollup && (
              <DetailField label="Rollup version" width="wide">
                {blockRollupVersion.toString()}
                <span className="mute">
                  {" "}
                  · current {chainInfo.rollupVersion.toString()}
                </span>
              </DetailField>
            )}
          </div>
        </div>
        <div className="panel">
          <div className="panel-head">
            <h3>
              Ethereum anchor<span className="tag">proposal · proof</span>
            </h3>
          </div>
          <div className="kv-grid">
            <DetailField label="Coinbase" width="wide">
              <AddressEtherscanLink
                address={block.header.globalVariables.coinbase}
                title="View coinbase on Etherscan"
              />
            </DetailField>
            <DetailField label="Fee recipient" width="wide">
              {block.header.globalVariables.feeRecipient}
            </DetailField>
            <DetailField label="L1 block" width="wide">
              <EtherscanResourceLink
                content={
                  l1Anchor?.l1BlockNumber !== undefined
                    ? `#${fmtNum(Number(l1Anchor.l1BlockNumber))}`
                    : "—"
                }
                address={
                  l1Anchor?.l1BlockNumber !== undefined
                    ? String(l1Anchor.l1BlockNumber)
                    : undefined
                }
                resource="block"
                title="View L1 block on Etherscan"
              />
            </DetailField>
            <DetailField label="L1 block hash" width="wide">
              <EtherscanResourceLink
                content={
                  l1Anchor?.l1BlockHash
                    ? truncateHashString(l1Anchor.l1BlockHash, 14, 12)
                    : "—"
                }
                address={l1Anchor?.l1BlockHash ?? undefined}
                resource="block"
                title="View L1 block on Etherscan"
              />
            </DetailField>
            <DetailField label="Proposal tx" width="wide">
              <TxEtherscanLink
                txHash={block.proposedOnL1?.l1TransactionHash ?? undefined}
                content={
                  block.proposedOnL1?.l1TransactionHash
                    ? truncateHashString(
                        block.proposedOnL1.l1TransactionHash,
                        14,
                        12,
                      )
                    : "—"
                }
                eventLog
                title="View block proposal transaction on Etherscan"
              />
              {block.proposedOnL1 && !block.proposedOnL1.isFinalized ? (
                <span className="mute">
                  {" "}
                  · {l1FinalityLabel(block.proposedOnL1.isFinalized)}
                </span>
              ) : null}
            </DetailField>
            <DetailField label="Rollup contract" width="wide">
              <AddressEtherscanLink address={l1Anchor?.l1ContractAddress} />
            </DetailField>
            <DetailField label="Prover" width="wide">
              <AddressEtherscanLink
                address={block.proofVerifiedOnL1?.proverId ?? undefined}
                content={
                  block.proofVerifiedOnL1?.proverId
                    ? truncateHashString(
                        block.proofVerifiedOnL1.proverId,
                        14,
                        12,
                      )
                    : "—"
                }
                title="View prover on Etherscan"
              />
            </DetailField>
            <DetailField label="Proof tx" width="wide">
              {proofNote ? (
                <span className="mute">{proofNote}</span>
              ) : (
                <>
                  <TxEtherscanLink
                    txHash={
                      block.proofVerifiedOnL1?.l1TransactionHash ?? undefined
                    }
                    content={
                      block.proofVerifiedOnL1?.l1TransactionHash
                        ? truncateHashString(
                            block.proofVerifiedOnL1.l1TransactionHash,
                            14,
                            12,
                          )
                        : "—"
                    }
                    eventLog
                    title="View proof verification transaction on Etherscan"
                  />
                  {block.proofVerifiedOnL1 ? (
                    <span className="mute"> · earliest finalized proof</span>
                  ) : null}
                  {checkpointHasOtherProofs &&
                  linkedCheckpoint !== undefined ? (
                    <>
                      <span className="mute"> · </span>
                      <Link
                        to="/checkpoints/$checkpointNumber"
                        params={{
                          checkpointNumber: linkedCheckpoint.toString(),
                        }}
                        hash="proofs"
                      >
                        other proofs of its checkpoint
                      </Link>
                    </>
                  ) : null}
                </>
              )}
            </DetailField>
            <DetailField label="Fee per L2 gas" width="wide">
              {fmtNum(block.header.globalVariables.gasFees.feePerL2Gas)}
            </DetailField>
            <DetailField label="Fee per DA gas" width="wide">
              {fmtNum(block.header.globalVariables.gasFees.feePerDaGas)}
            </DetailField>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="tabs">
          <button
            className={tab === "txs" ? "on" : ""}
            onClick={() => setTab("txs")}
          >
            Tx effects<span className="c">{txCount}</span>
          </button>
          <button
            className={tab === "roots" ? "on" : ""}
            onClick={() => setTab("roots")}
          >
            Roots<span className="c">3</span>
          </button>
          <button
            className={tab === "contracts" ? "on" : ""}
            onClick={() => setTab("contracts")}
          >
            Contracts<span className="c">0</span>
          </button>
        </div>
        {tab === "txs" && (
          <div>
            <div className="block-tx-head">
              <div>Tx hash</div>
              <div style={{ textAlign: "right" }}>Idx</div>
              <div style={{ textAlign: "right" }}>Fee ({feeJuiceSymbol})</div>
            </div>
            {orphaned && (
              <div className="block-tx-note">
                a tx that a later block also mined is listed under that block
              </div>
            )}
            {block.body.txEffects.map(({ txHash }, i) => {
              const fee = orphaned ? undefined : feeByTxHash.get(txHash);
              return (
                <Link
                  key={txHash}
                  className="block-tx-row"
                  to="/tx-effects/$hash"
                  params={{ hash: txHash }}
                >
                  <HashCell value={txHash} />
                  <span className="idx">{orphaned ? "—" : i}</span>
                  <span className="num">
                    {fee === undefined ? (
                      "—"
                    ) : (
                      <>
                        {formatFees(fee, feeJuiceDecimals)}
                        <HiddenUnit unit={feeJuiceSymbol} />
                      </>
                    )}
                  </span>
                </Link>
              );
            })}
            {txCount === 0 && (
              <div className="empty-state">no tx-effects in this block</div>
            )}
          </div>
        )}
        {tab === "roots" && (
          <div className="kv-grid">
            <DetailField label="Note hash tree" width="wide">
              {block.header.state.partial.noteHashTree.root}
            </DetailField>
            <DetailField label="Nullifier tree" width="wide">
              {block.header.state.partial.nullifierTree.root}
            </DetailField>
            <DetailField label="Public data tree" width="wide">
              {block.header.state.partial.publicDataTree.root}
            </DetailField>
            <DetailField label="L1→L2 message tree" width="wide">
              {block.header.state.l1ToL2MessageTree.root}
            </DetailField>
          </div>
        )}
        {tab === "contracts" && (
          <div className="empty-state">
            contract deployments per block not surfaced by the API
          </div>
        )}
      </div>
    </Shell>
  );
};
