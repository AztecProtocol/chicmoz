import {
  type ChicmozL2Checkpoint,
  isCheckpointNumberString,
} from "@chicmoz-pkg/types";
import { Link, useParams } from "@tanstack/react-router";
import { type FC } from "react";
import { isNotFoundError } from "~/api/client";
import {
  AddressEtherscanLink,
  DetailEmptyState,
  DetailField,
  EtherscanResourceLink,
  HashCell,
  StatusPill,
  TxEtherscanLink,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useGetCheckpoint } from "~/hooks/api";
import { blockStatusToDisplay } from "~/lib/block-status";
import { l1FinalityLabel, unlistedProofNote } from "~/lib/checkpoint";
import { ageStr, fmtNum, toIsoUtc, truncateHashString } from "~/lib/utils";

const ProposalFields: FC<{
  proposal: NonNullable<ChicmozL2Checkpoint["proposedOnL1"]>;
}> = ({ proposal }) => (
  <>
    <DetailField label="Proposal tx" width="wide">
      <TxEtherscanLink
        txHash={proposal.l1TransactionHash ?? undefined}
        content={
          proposal.l1TransactionHash
            ? truncateHashString(proposal.l1TransactionHash, 14, 12)
            : "—"
        }
        eventLog
        title="View checkpoint proposal transaction on Etherscan"
      />
    </DetailField>
    <DetailField label="Finality" width="wide">
      {l1FinalityLabel(proposal.isFinalized)}
    </DetailField>
    <DetailField label="L1 block" width="wide">
      <EtherscanResourceLink
        content={`#${fmtNum(proposal.l1BlockNumber)} · ethereum`}
        address={proposal.l1BlockNumber.toString()}
        resource="block"
        title="View L1 block on Etherscan"
      />
    </DetailField>
    <DetailField label="L1 block hash" width="wide">
      <EtherscanResourceLink
        content={truncateHashString(proposal.l1BlockHash, 14, 12)}
        address={proposal.l1BlockHash}
        resource="block"
        title="View L1 block on Etherscan"
      />
    </DetailField>
    <DetailField label="L1 timestamp" width="wide">
      {proposal.l1BlockTimestamp ? (
        <>
          {toIsoUtc(proposal.l1BlockTimestamp)}{" "}
          <span className="mute">· {ageStr(proposal.l1BlockTimestamp)}</span>
        </>
      ) : (
        "—"
      )}
    </DetailField>
    <DetailField label="Rollup contract" width="wide">
      <AddressEtherscanLink address={proposal.l1ContractAddress} />
    </DetailField>
  </>
);

export const CheckpointDetailPage: FC = () => {
  const { checkpointNumber = "" } = useParams({ strict: false });
  const {
    data: checkpoint,
    isLoading,
    isError,
    error,
    isFetching,
    refetch,
  } = useGetCheckpoint(checkpointNumber);

  const stubCrumbs = [
    { label: "aztec-scan", to: "/" },
    { label: "checkpoints", to: "/checkpoints" },
    { label: `#${checkpointNumber}`, active: true },
  ];
  if (isLoading) {
    return (
      <DetailEmptyState
        active="checkpoints"
        crumbs={stubCrumbs}
        comment={`/api/l2/checkpoints/${checkpointNumber}`}
        message="loading checkpoint…"
      />
    );
  }
  if (isError && !isNotFoundError(error)) {
    return (
      <DetailEmptyState
        active="checkpoints"
        crumbs={stubCrumbs}
        message="couldn't load checkpoint"
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }
  if (!checkpoint) {
    return (
      <DetailEmptyState
        active="checkpoints"
        crumbs={stubCrumbs}
        message="checkpoint not found"
      />
    );
  }

  const number = checkpoint.checkpointNumber;
  const next = (number + 1n).toString();
  const status = blockStatusToDisplay(checkpoint.status);
  const proposal = checkpoint.proposedOnL1;
  const lastTimestamp =
    checkpoint.blocks[checkpoint.blocks.length - 1]?.timestamp;
  const blockCountLabel = `${checkpoint.blockCount} ${
    checkpoint.blockCount === 1 ? "block" : "blocks"
  }`;

  return (
    <Shell active="checkpoints">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "checkpoints", to: "/checkpoints" },
          { label: `#${number.toString()}`, active: true },
        ]}
        comment={`/api/l2/checkpoints/${number.toString()}`}
      />

      <div className="detail-header with-nav">
        <div>
          <div className="kicker">Checkpoint · {ageStr(lastTimestamp)}</div>
          <h1>
            <span className="pfx">#</span>
            {number.toString()}
          </h1>
          <div className="meta-row">
            <StatusPill status={status} />
            <span className="meta-line">
              {blockCountLabel} · slot {fmtNum(checkpoint.slot)}
            </span>
          </div>
        </div>
        <div className="nav-pair">
          {number > 1n && (
            <Link
              to="/checkpoints/$checkpointNumber"
              params={{ checkpointNumber: (number - 1n).toString() }}
            >
              ‹ #{(number - 1n).toString()}
            </Link>
          )}
          {isCheckpointNumberString(next) && (
            <Link
              to="/checkpoints/$checkpointNumber"
              params={{ checkpointNumber: next }}
            >
              #{next} ›
            </Link>
          )}
        </div>
      </div>

      <div className="split">
        <div className="panel">
          <div className="panel-head">
            <h3>
              Header<span className="tag">checkpoint summary</span>
            </h3>
          </div>
          <div className="kv-grid">
            <DetailField label="Number" width="wide">
              {number.toString()}
            </DetailField>
            <DetailField label="Slot" width="wide">
              {fmtNum(checkpoint.slot)}
            </DetailField>
            <DetailField label="Epoch" width="wide">
              {checkpoint.epoch === null ? (
                <span className="mute">not known yet</span>
              ) : (
                fmtNum(checkpoint.epoch)
              )}
            </DetailField>
            <DetailField label="Status" width="wide">
              {status}
            </DetailField>
            <DetailField label="Blocks" width="wide">
              <Link
                to="/blocks/$blockNumber"
                params={{ blockNumber: checkpoint.firstBlock.toString() }}
              >
                #{fmtNum(checkpoint.firstBlock)}
              </Link>
              {" – "}
              <Link
                to="/blocks/$blockNumber"
                params={{ blockNumber: checkpoint.lastBlock.toString() }}
              >
                #{fmtNum(checkpoint.lastBlock)}
              </Link>
              <span className="mute"> · {blockCountLabel}</span>
            </DetailField>
            <DetailField label="Archive root" width="wide">
              {checkpoint.archiveRoot ?? "—"}
            </DetailField>
          </div>
        </div>
        <div className="panel">
          <div className="panel-head">
            <h3>
              Settlement<span className="tag">L1 proposal</span>
            </h3>
          </div>
          {proposal ? (
            <div className="kv-grid">
              <ProposalFields proposal={proposal} />
            </div>
          ) : (
            <div className="empty-state">not on L1 yet</div>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Blocks<span className="c">{checkpoint.blocks.length}</span>
          </h3>
        </div>
        <div className="table-head checkpoint-block-cols">
          <div>Height</div>
          <div>Hash</div>
          <div className="right">Block</div>
          <div className="right">Txs</div>
          <div className="right">Age</div>
        </div>
        {checkpoint.blocks.map((block) => (
          <Link
            key={block.hash}
            className="trow checkpoint-block-cols"
            to="/blocks/$blockNumber"
            params={{ blockNumber: block.height.toString() }}
          >
            <span className="h">
              <span className="pfx">#</span>
              {fmtNum(block.height)}
            </span>
            <HashCell value={block.hash} />
            <span className="num">
              {block.indexWithinCheckpoint === null
                ? "—"
                : block.indexWithinCheckpoint + 1}
            </span>
            <span className="num">{block.txCount}</span>
            <span className="age">{ageStr(block.timestamp)}</span>
          </Link>
        ))}
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Proofs<span className="tag">finalized on Ethereum</span>
          </h3>
        </div>
        {checkpoint.proofs.length > 0 ? (
          <>
            <div className="table-head checkpoint-proof-cols">
              <div>Prover</div>
              <div>Proof tx</div>
              <div className="right">End checkpoint</div>
              <div className="right">L1 block</div>
              <div className="right">Age</div>
            </div>
            {checkpoint.proofs.map((proof) => (
              <div
                key={`${proof.lastCheckpointNumber}-${proof.proverId}`}
                className="trow checkpoint-proof-cols"
              >
                <AddressEtherscanLink
                  address={proof.proverId}
                  content={truncateHashString(proof.proverId, 10, 8)}
                  title="View prover on Etherscan"
                />
                <TxEtherscanLink
                  txHash={proof.l1TransactionHash ?? undefined}
                  content={
                    proof.l1TransactionHash
                      ? truncateHashString(proof.l1TransactionHash, 10, 8)
                      : "—"
                  }
                  eventLog
                  title="View proof verification transaction on Etherscan"
                />
                <span className="num">
                  {proof.lastCheckpointNumber === number ? (
                    proof.lastCheckpointNumber.toString()
                  ) : (
                    <Link
                      to="/checkpoints/$checkpointNumber"
                      params={{
                        checkpointNumber: proof.lastCheckpointNumber.toString(),
                      }}
                    >
                      {proof.lastCheckpointNumber.toString()}
                    </Link>
                  )}
                </span>
                <span className="num">#{fmtNum(proof.l1BlockNumber)}</span>
                <span className="age">{ageStr(proof.l1BlockTimestamp)}</span>
              </div>
            ))}
          </>
        ) : (
          <div className="empty-state">
            {unlistedProofNote(status) ?? "not proven yet"}
          </div>
        )}
      </div>

      {checkpoint.otherProposals.length > 0 ? (
        <div className="panel">
          <div className="panel-head">
            <h3>
              Other proposals with this number
              <span className="c">{checkpoint.otherProposals.length}</span>
            </h3>
          </div>
          <div className="block-tx-note">
            proposals of this number whose archive matches no canonical block
          </div>
          <div className="table-head checkpoint-proposal-cols">
            <div>Archive</div>
            <div>Proposal tx</div>
            <div className="right">L1 block</div>
          </div>
          {checkpoint.otherProposals.map((other) => (
            <div key={other.archive} className="trow checkpoint-proposal-cols">
              <HashCell value={other.archive} />
              <TxEtherscanLink
                txHash={other.l1TransactionHash ?? undefined}
                content={
                  other.l1TransactionHash
                    ? truncateHashString(other.l1TransactionHash, 10, 8)
                    : "—"
                }
                eventLog
                title="View proposal transaction on Etherscan"
              />
              <span className="num">#{fmtNum(other.l1BlockNumber)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </Shell>
  );
};
