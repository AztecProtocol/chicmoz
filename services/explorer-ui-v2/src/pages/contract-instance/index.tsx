import { getContractInstanceVerificationStatus } from "@chicmoz-pkg/types";
import { Link, useParams } from "@tanstack/react-router";
import { type FC, useMemo, useState } from "react";
import { isNotFoundError } from "~/api/client";
import {
  ContractBlockLink,
  DetailEmptyState,
  DetailField,
  EtherscanAddressLink,
  ExternalAnchor,
  HashCell,
  L2AddressLink,
  Pagination,
  TokenEtherscanLink,
  TxEtherscanLink,
  VerificationPillLink,
} from "~/components/common";
import { L2ToL1MsgsTable } from "~/components/data/l2-to-l1-msgs-table";
import { PublicCallRequestsTable } from "~/components/data/public-call-requests-table";
import { ConsoleHead, Shell } from "~/components/layout";
import {
  useContractInstance,
  useContractInstanceBalance,
  useContractInstanceBalanceHistory,
  useContractInstanceFpcRelationships,
  useContractInstanceFpcTransactions,
  useChainInfo,
  useL2ToL1MsgsByContract,
  useL1FeeJuicePortalDepositsByAddress,
} from "~/hooks/api";
import { usePublicCallPages } from "~/hooks/use-public-call-pages";
import {
  ageStr,
  formatFees,
  getFeeJuiceSymbol,
  truncateHashString,
} from "~/lib/utils";
import {
  balanceChangeOverDay,
  describeBalanceChange,
  describeSnapshotCount,
} from "./balance-change";

type Tab = "balance" | "history" | "calls" | "l2l1" | "deposits";

const ORPHANED_TITLE_ID = "instance-orphaned-title";

const BALANCE_RECORDING_NOTE =
  "A balance is recorded only for a transaction this explorer saw while it was pending, once its block is proven, and only for the address that paid its fee and the addresses that sent its public calls. A public call made from inside another public call records nothing. A zero balance is not recorded, so an address that has spent all of it still shows its last recorded balance.";

type TimelineEntry = {
  ts: number;
  balance: bigint;
  sourceTxHash?: string;
  feeRecipient?: string | null;
  spent: bigint | null;
  blockNumber?: bigint;
};

export const ContractInstancePage: FC = () => {
  const { address = "" } = useParams({ strict: false });
  const {
    data: instance,
    isLoading,
    isError,
    error,
    isFetching,
    refetch,
  } = useContractInstance(address);
  const { data: balance } = useContractInstanceBalance(address);
  const { data: history, isError: historyFailed } =
    useContractInstanceBalanceHistory(address);
  const { data: fpcRelationships } = useContractInstanceFpcRelationships(address);
  const { data: fpcTx } = useContractInstanceFpcTransactions(address);
  const { data: chainInfo } = useChainInfo();
  const publicCalls = usePublicCallPages("contract", address);
  const { data: l2ToL1Msgs } = useL2ToL1MsgsByContract(address);
  const { data: deposits } = useL1FeeJuicePortalDepositsByAddress(address);

  const [tab, setTab] = useState<Tab>("balance");

  const feeJuiceDecimals = chainInfo?.feeJuiceDecimals ?? 18;
  const feeJuiceSymbol = getFeeJuiceSymbol(chainInfo?.feeJuiceSymbol);
  const feeJuiceAddress = chainInfo?.l1ContractAddresses?.feeJuiceAddress;

  // Build pure balance-snapshot timeline (newest-first).
  const timeline = useMemo((): TimelineEntry[] => {
    const reversed = (history ?? []).slice().reverse();
    const entries: TimelineEntry[] = [];
    for (let i = 0; i < reversed.length; i++) {
      const h = reversed[i];
      const spent = i < reversed.length - 1 ? reversed[i + 1].balance - h.balance : null;
      entries.push({
        ts: h.timestamp,
        balance: h.balance,
        sourceTxHash: h.sourceTxHash,
        feeRecipient: h.feeRecipient,
        spent,
        blockNumber: h.blockNumber,
      });
    }
    return entries;
  }, [history]);

  const stubCrumbs = [
    { label: "aztec-scan", to: "/" },
    { label: "contracts", to: "/contracts" },
    { label: "instances" },
    { label: truncateHashString(address, 8, 6), active: true },
  ];
  if (isLoading) {
    return (
      <DetailEmptyState
        active="contracts"
        crumbs={stubCrumbs}
        message="loading instance…"
      />
    );
  }
  if (isError && !isNotFoundError(error)) {
    return (
      <DetailEmptyState
        active="contracts"
        crumbs={stubCrumbs}
        message="couldn't load contract instance"
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }
  if (!instance) {
    return (
      <DetailEmptyState
        active="contracts"
        crumbs={stubCrumbs}
        message="instance not found"
      />
    );
  }

  const verificationStatus = getContractInstanceVerificationStatus(instance);
  const className =
    instance.artifactContractName ??
    instance.standardContractType ??
    "Contract";

  const maxBal = history?.length
    ? Number(
        history.reduce(
          (m, h) => (h.balance > m ? h.balance : m),
          history[0].balance,
        ),
      )
    : 0;

  const snapshotCols =
    fpcTx && fpcTx.asFeePayer.length > 0
      ? "hist-snapshots with-paid-for"
      : "hist-snapshots";

  const balanceChange =
    balance && history
      ? balanceChangeOverDay(history, balance, Date.now())
      : undefined;
  const balanceChangeText =
    balanceChange && describeBalanceChange(balanceChange, feeJuiceDecimals);

  // The two answers are read apart and the history is cached, so either can
  // hold a snapshot the other lacks. Only an empty balance answer may say
  // nothing is recorded, and never beside a history that shows a snapshot.
  const noBalanceRecorded = balance === null && !history?.length;
  let emptyHistoryText = "no snapshots in the balance history";
  if (history === undefined) {
    emptyHistoryText = historyFailed
      ? "couldn't load the balance history"
      : "loading balance history…";
  } else if (noBalanceRecorded) {
    emptyHistoryText = "no fee juice balance recorded for this address";
  }

  return (
    <Shell active="contracts">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "contracts", to: "/contracts" },
          { label: "instances" },
          { label: truncateHashString(address, 10, 8), active: true },
        ]}
      />

      {instance.isOrphaned && (
        <section
          className="retired-notice danger"
          aria-labelledby={ORPHANED_TITLE_ID}
        >
          <div className="retired-notice-text">
            <strong id={ORPHANED_TITLE_ID}>Orphaned</strong>
            <p>
              This instance was deployed in a block that is no longer part of
              the chain. It may be deployed again in a later block.
            </p>
          </div>
        </section>
      )}

      <div className="detail-header">
        <div className="kicker">Contract instance</div>
        <h1 className="sans">
          {className}{" "}
          <span
            style={{
              color: "var(--ink-3)",
              fontFamily: "var(--mono)",
              fontSize: 14,
            }}
          >
            · instance
          </span>
        </h1>
        <div className="subhash">{instance.address}</div>
        <div className="meta-row">
          <VerificationPillLink
            kind="artifact"
            verified={verificationStatus.artifactVerified}
          />
          <VerificationPillLink
            kind="source"
            verified={verificationStatus.sourceVerified}
          />
          <VerificationPillLink
            kind="deployment"
            verified={verificationStatus.deploymentVerified}
          />
          <VerificationPillLink
            kind="aztecScanNotes"
            verified={verificationStatus.aztecScanNotesListed}
          />
          {fpcRelationships && fpcRelationships.sponsoredAddresses.length > 0 && (
            <span className="tag-chip tag-chip-fpc">FPC</span>
          )}
        </div>
        {balance && (
          <div className="meta-line balance-line">
            last recorded fee balance{" "}
            {formatFees(balance.balance, feeJuiceDecimals)}
            <TokenEtherscanLink
              symbol={feeJuiceSymbol}
              address={feeJuiceAddress}
              className="u"
            />
            {" · "}
            {ageStr(balance.timestamp)}
            {balanceChangeText && <> · {balanceChangeText}</>}
          </div>
        )}
      </div>

      {instance.aztecScanNotes && (
        <div className="panel">
          <div className="panel-head">
            <h3>
              AztecScan notes
              <span className="tag">curated metadata</span>
            </h3>
            {instance.aztecScanNotes.category && (
              <span className="tag-chip tag-chip-ok">
                {instance.aztecScanNotes.category}
              </span>
            )}
          </div>
          <div className="kv-grid">
            <DetailField label="Name" width="extra-wide">
              {instance.aztecScanNotes.name}
            </DetailField>
            <DetailField label="Origin" width="extra-wide">
              {instance.aztecScanNotes.origin}
            </DetailField>
            <DetailField label="Comment" width="extra-wide">
              {instance.aztecScanNotes.comment}
            </DetailField>
            {instance.aztecScanNotes.relatedL1ContractAddresses?.length ? (
              <DetailField label="Related L1 contracts" width="extra-wide">
                <div className="stack">
                  {instance.aztecScanNotes.relatedL1ContractAddresses.map(
                    (related) =>
                      related ? (
                        <div key={`${related.address}-${related.note}`}>
                          <span className="mono">{related.address}</span>
                          <span className="mute"> · {related.note}</span>
                        </div>
                      ) : null,
                  )}
                </div>
              </DetailField>
            ) : null}
          </div>
        </div>
      )}

      <div className="panel">
        <div className="panel-head">
          <h3>
            Instance header
            <span className="tag">deployed instance</span>
          </h3>
        </div>
        <div className="kv-grid">
          <DetailField label="Address" width="extra-wide">
            {instance.address}
          </DetailField>
          <DetailField label="Contract class" width="extra-wide">
            <Link
              to="/contracts/classes/$id/versions/$version"
              params={{
                id: instance.contractClassId,
                version: String(instance.version),
              }}
            >
              {className} v{instance.version}
            </Link>{" "}
            <span className="mute">· {instance.contractClassId}</span>
          </DetailField>
          <DetailField label="Initialization hash" width="extra-wide">
            {instance.initializationHash}
          </DetailField>
          <DetailField label="Immutables hash" width="extra-wide">
            {instance.immutablesHash}
          </DetailField>
          <DetailField label="Deployer" width="extra-wide">
            <L2AddressLink address={instance.deployer} truncate={false} />
          </DetailField>
          <DetailField label="Salt" width="extra-wide">
            {instance.salt}
          </DetailField>
          <DetailField label="Deployment block" width="extra-wide">
            <ContractBlockLink
              blockHash={instance.blockHash}
              blockHeight={instance.blockHeight}
              orphaned={instance.isOrphaned}
            />
          </DetailField>
          <DetailField label="Artifact hash" width="extra-wide">
            {instance.artifactHash}
          </DetailField>
        </div>
      </div>

      {instance.deployerMetadata && (
        <div className="panel">
          <div className="panel-head">
            <h3>
              Deployer metadata
              <span className="tag">submitted metadata</span>
            </h3>
            {instance.deployerMetadata.reviewedAt && (
              <span
                className="tag-chip tag-chip-ok"
                title="Reviewed by aztec-scan"
              >
                ✓ reviewed
              </span>
            )}
          </div>
          <div className="kv-grid">
            <DetailField label="Creator" width="extra-wide">
              {instance.deployerMetadata.creatorName}
            </DetailField>
            <DetailField label="Contact" width="extra-wide">
              {instance.deployerMetadata.creatorContact}
            </DetailField>
            <DetailField label="Identifier" width="extra-wide">
              {instance.deployerMetadata.contractIdentifier}
            </DetailField>
            <DetailField label="Details" width="extra-wide">
              {instance.deployerMetadata.details}
            </DetailField>
            {instance.deployerMetadata.appUrl && (
              <DetailField label="App" width="extra-wide">
                <ExternalAnchor href={instance.deployerMetadata.appUrl}>
                  {instance.deployerMetadata.appUrl}
                </ExternalAnchor>
              </DetailField>
            )}
            {instance.deployerMetadata.repoUrl && (
              <DetailField label="Repository" width="extra-wide">
                <ExternalAnchor href={instance.deployerMetadata.repoUrl}>
                  {instance.deployerMetadata.repoUrl}
                </ExternalAnchor>
              </DetailField>
            )}
            <DetailField label="Uploaded" width="extra-wide">
              {new Date(instance.deployerMetadata.uploadedAt)
                .toISOString()
                .slice(0, 10)}
            </DetailField>
          </div>
        </div>
      )}

      <div className="panel">
        <div className="tabs">
          <button
            className={tab === "balance" ? "on" : ""}
            onClick={() => setTab("balance")}
          >
            Balance
          </button>
          <button
            className={tab === "history" ? "on" : ""}
            onClick={() => setTab("history")}
          >
            Balance history
            <span className="c">{timeline.length + (fpcTx?.asSponsored?.length ?? 0)}</span>
          </button>
          <button
            className={tab === "calls" ? "on" : ""}
            onClick={() => setTab("calls")}
          >
            Public calls
            <span className="c">{publicCalls.summary?.total ?? 0}</span>
          </button>
          <button
            className={tab === "l2l1" ? "on" : ""}
            onClick={() => setTab("l2l1")}
          >
            L2 → L1 msgs
            <span className="c">{l2ToL1Msgs?.length ?? 0}</span>
          </button>
          <button
            className={tab === "deposits" ? "on" : ""}
            onClick={() => setTab("deposits")}
          >
            L1 deposits
            <span className="c">{deposits?.length ?? 0}</span>
          </button>
        </div>
        {tab === "balance" && (
          <div className="balance-block">
            {noBalanceRecorded && (
              <div className="balance-sub">
                No fee juice balance is recorded for this address.
              </div>
            )}
            {!balance && !noBalanceRecorded && (
              <div className="balance-big">—</div>
            )}
            {balance && (
              <>
                <div className="balance-big">
                  {formatFees(balance.balance, feeJuiceDecimals)}
                  <TokenEtherscanLink
                    symbol={feeJuiceSymbol}
                    address={feeJuiceAddress}
                    className="u"
                  />
                </div>
                <div className="balance-sub">
                  {[
                    `last recorded ${ageStr(balance.timestamp)}`,
                    balanceChangeText,
                    history && history.length > 0
                      ? describeSnapshotCount(history.length)
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </>
            )}
            {history && history.length > 1 && maxBal > 0 && (
              <>
                <div className="spark">
                  {history.map((b, i) => (
                    <div
                      key={i}
                      className="bar"
                      style={{
                        height: `${(Number(b.balance) / maxBal) * 100}%`,
                      }}
                      title={`${formatFees(b.balance, feeJuiceDecimals)} ${feeJuiceSymbol} · ${ageStr(b.timestamp)}`}
                    />
                  ))}
                </div>
                <div className="spark-axis">
                  <span>{ageStr(history[0].timestamp)}</span>
                  <span>·</span>
                  <span>{ageStr(history[history.length - 1].timestamp)}</span>
                </div>
              </>
            )}
            {balance !== undefined && (
              <p className="balance-note">{BALANCE_RECORDING_NOTE}</p>
            )}
          </div>
        )}
        {tab === "history" && (
          <>
            {timeline.length > 0 && (
              <div className={`hist-head ${snapshotCols}`}>
                <div>Block</div>
                <div>Balance</div>
                <div>Paid/Received</div>
                <div>Tx</div>
                {fpcTx && fpcTx.asFeePayer.length > 0 && <div>Paid for</div>}
                <div className="right">Timestamp</div>
              </div>
            )}
            {timeline.map((entry, i) => {
              const { balance: bal, sourceTxHash, feeRecipient, spent, ts, blockNumber } = entry;

              const fpcMatch = sourceTxHash
                ? fpcTx?.asFeePayer.find((f) => f.txHash === sourceTxHash)
                : undefined;

              let changeEl: React.ReactNode;
              if (spent === null || spent === 0n) {
                changeEl = <span style={{ color: "var(--ink-3)" }}>—</span>;
              } else if (spent > 0n) {
                changeEl = (
                  <span>
                    <span style={{ color: "var(--red)" }}>−{formatFees(spent, feeJuiceDecimals)}</span>
                    <span style={{ display: "block", fontSize: "0.75em", color: "var(--ink-3)", marginTop: 2 }}>L2 fee paid</span>
                  </span>
                );
              } else {
                changeEl = (
                  <span>
                    <span style={{ color: "var(--green)" }}>+{formatFees(-spent, feeJuiceDecimals)}</span>
                    <span style={{ display: "block", fontSize: "0.75em", color: "var(--ink-3)", marginTop: 2 }}>received</span>
                  </span>
                );
              }

              return (
                <div key={`snap-${i}`} className={`hist-row ${snapshotCols}`}>
                  <span className="hash" style={{ textAlign: "left" }}>
                    {blockNumber !== undefined ? (
                      <Link to="/blocks/$blockNumber" params={{ blockNumber: blockNumber.toString() }}>
                        {blockNumber.toString()}
                      </Link>
                    ) : (
                      <span style={{ color: "var(--ink-3)" }} title="Block number not yet available">?</span>
                    )}
                  </span>
                  <span className="num" style={{ textAlign: "left" }}>
                    {formatFees(bal, feeJuiceDecimals)}
                    <TokenEtherscanLink
                      symbol={feeJuiceSymbol}
                      address={feeJuiceAddress}
                      className="u"
                    />
                  </span>
                  <span className="num" style={{ textAlign: "left" }}>{changeEl}</span>
                  <span className="hash">
                    {sourceTxHash ? (
                      <Link to="/tx-effects/$hash" params={{ hash: sourceTxHash }}>
                        <HashCell value={sourceTxHash} />
                      </Link>
                    ) : (
                      <span style={{ color: "var(--ink-3)" }}>—</span>
                    )}
                    {feeRecipient && spent !== null && spent > 0n && (
                      <span
                        style={{
                          display: "block",
                          fontSize: "0.75em",
                          color: "var(--ink-3)",
                          marginTop: 2,
                        }}
                      >
                        {"to "}
                        <Link to="/address/$address" params={{ address: feeRecipient }}>
                          {truncateHashString(feeRecipient, 6, 4)}
                        </Link>
                      </span>
                    )}
                  </span>
                  {fpcTx && fpcTx.asFeePayer.length > 0 && (
                    <span className="hash">
                      {fpcMatch ? (
                        <Link to="/address/$address" params={{ address: fpcMatch.sponsoredAddress }}>
                          <HashCell value={fpcMatch.sponsoredAddress} />
                        </Link>
                      ) : (
                        <span style={{ color: "var(--ink-3)" }}>—</span>
                      )}
                    </span>
                  )}
                  <span className="age" style={{ textAlign: "right" }}>
                    <span title={ageStr(ts)}>
                      {new Date(ts).toISOString().replace("T", " ").slice(0, 19)}
                    </span>
                  </span>
                </div>
              );
            })}
            {timeline.length === 0 && !(fpcTx && fpcTx.asSponsored.length > 0) && (
              <div className="empty-state">{emptyHistoryText}</div>
            )}
            {timeline.length === 0 && fpcTx && fpcTx.asSponsored.length > 0 && (
              <>
                <div className="hist-head hist-sponsored">
                  <div>Block</div>
                  <div>Fee</div>
                  <div>Paid by</div>
                  <div>Tx</div>
                  <div className="right">Timestamp</div>
                </div>
                {fpcTx.asSponsored.map((entry, i) => (
                  <div key={`fpc-tx-${i}`} className="hist-row hist-sponsored">
                    <span className="hash" style={{ textAlign: "left" }}>
                      <Link
                        to="/blocks/$blockNumber"
                        params={{ blockNumber: entry.blockHeight.toString() }}
                      >
                        {entry.blockHeight.toString()}
                      </Link>
                    </span>
                    <span className="num" style={{ textAlign: "left" }}>
                      {formatFees(BigInt(entry.transactionFee), feeJuiceDecimals)}
                      <TokenEtherscanLink
                        symbol={feeJuiceSymbol}
                        address={feeJuiceAddress}
                        className="u"
                      />
                    </span>
                    <span className="hash">
                      <Link
                        to="/address/$address"
                        params={{ address: entry.feePayer }}
                      >
                        <HashCell value={entry.feePayer} />
                      </Link>
                    </span>
                    <span className="hash">
                      <Link
                        to="/tx-effects/$hash"
                        params={{ hash: entry.txHash }}
                      >
                        <HashCell value={entry.txHash} />
                      </Link>
                    </span>
                    <span className="age" style={{ textAlign: "right" }}>
                      <span title={ageStr(entry.timestamp)}>
                        {new Date(entry.timestamp)
                          .toISOString()
                          .replace("T", " ")
                          .slice(0, 19)}
                      </span>
                    </span>
                  </div>
                ))}
              </>
            )}
          </>
        )}
        {tab === "calls" && (
          <>
            <PublicCallRequestsTable data={publicCalls.rows} />
            {publicCalls.pagination && (
              <Pagination {...publicCalls.pagination} />
            )}
          </>
        )}
        {tab === "l2l1" && (
          <L2ToL1MsgsTable
            data={l2ToL1Msgs}
            emptyMessage="no L2 → L1 messages from this contract"
          />
        )}
        {tab === "deposits" && (
          <>
            {!(deposits?.length) ? (
              <div className="empty-state">no L1 deposits</div>
            ) : (
              <>
                <div className="hist-head hist-head-4col">
                  <div className="right">Amount ({feeJuiceSymbol})</div>
                  <div>L1 tx</div>
                  <div>From</div>
                  <div className="right">Timestamp</div>
                </div>
                {deposits.map((d, i) => {
                  const ts = d.l1BlockTimestamp ? Number(d.l1BlockTimestamp) : 0;
                  return (
                    <div key={`dep-${i}`} className="hist-row hist-row-4col">
                      <span className="num" style={{ textAlign: "left", color: "var(--green)" }}>
                        +{formatFees(d.amount, feeJuiceDecimals)}
                      </span>
                      <span className="hash">
                        {d.l1TransactionHash ? (
                          <TxEtherscanLink
                            txHash={d.l1TransactionHash}
                            content={truncateHashString(d.l1TransactionHash, 8, 6)}
                            title={`secret hash: ${d.secretHash}`}
                          />
                        ) : (
                          <span style={{ color: "var(--ink-3)" }}>—</span>
                        )}
                      </span>
                      <span className="hash">
                        {d.l1Sender ? (
                          <EtherscanAddressLink
                            endpoint={`/address/${d.l1Sender}`}
                            content={truncateHashString(d.l1Sender, 6, 4)}
                            title={d.l1Sender}
                          />
                        ) : (
                          <span style={{ color: "var(--ink-3)" }}>—</span>
                        )}
                      </span>
                      <span className="age" style={{ textAlign: "right" }}>
                        {ts ? (
                          <span title={ageStr(ts)}>
                            {new Date(ts).toISOString().replace("T", " ").slice(0, 19)}
                          </span>
                        ) : (
                          <span style={{ color: "var(--ink-3)" }}>—</span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </>
            )}
          </>
        )}
      </div>
    </Shell>
  );
};
