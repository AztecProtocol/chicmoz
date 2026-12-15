import { useParams } from "@tanstack/react-router";
import { type FC, type ReactNode, useMemo } from "react";
import {
  AddressEtherscanLink,
  DetailEmptyState,
  DetailField,
  StatusPill,
  TokenEtherscanLink,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { LatestL1EventNote } from "~/components/validators/latest-l1-event-note";
import { ValidatorTimeline } from "~/components/validators/validator-timeline";
import {
  useChainInfo,
  useL1L2Validator,
  useL1L2ValidatorHistory,
  useL1L2ValidatorL1Events,
} from "~/hooks/api";
import { lookupLoading } from "~/hooks/api/utils";
import {
  ageStr,
  fmtNum,
  formatStake,
  getStakingAssetSymbol,
  toIsoUtc,
  truncateHashString,
} from "~/lib/utils";
import {
  VALIDATOR_STATUS_LABELS,
  validatorStatusToDisplay,
} from "~/lib/validator-status";
import {
  buildValidatorTimeline,
  foldQueueRuns,
  l1EventsSummary,
  newestStateEvent,
  slashedTotal,
} from "~/lib/validator-timeline";
import { L1EventsOnly } from "./l1-events-only";
import { L1_FINALITY_NOTE, truncatedNote } from "./notes";

export const ValidatorDetailPage: FC = () => {
  const { attesterAddress = "" } = useParams({ strict: false });
  const validatorQuery = useL1L2Validator(attesterAddress);
  const { data: validator, isError, isFetching, refetch } = validatorQuery;
  // Asked for in parallel: an address without a validator may still have events.
  const l1EventsQuery = useL1L2ValidatorL1Events(attesterAddress);
  const { data: history } = useL1L2ValidatorHistory(attesterAddress);
  const { data: chainInfo } = useChainInfo();
  const decimals = chainInfo?.stakingAssetDecimals ?? 18;
  const symbol = getStakingAssetSymbol(chainInfo?.stakingAssetSymbol);
  const unit = useMemo(() => ({ decimals, symbol }), [decimals, symbol]);
  // Null: the API predates the L1 staking timeline, so only roll-call rows exist.
  const l1Events = l1EventsQuery.data;
  const timeline = useMemo(
    () =>
      foldQueueRuns(
        buildValidatorTimeline(history ?? [], l1Events?.events ?? [], unit),
      ),
    [history, l1Events, unit],
  );

  const crumbs = [
    { label: "aztec-scan", to: "/" },
    { label: "validators", to: "/validators" },
    { label: truncateHashString(attesterAddress, 10, 8), active: true },
  ];
  if (lookupLoading(validatorQuery)) {
    return (
      <DetailEmptyState
        active="validators"
        crumbs={crumbs}
        message="loading validator…"
      />
    );
  }
  if (isError) {
    return (
      <DetailEmptyState
        active="validators"
        crumbs={crumbs}
        message="couldn't load validator"
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }
  if (!validator) {
    if (l1EventsQuery.isPending) {
      return (
        <DetailEmptyState
          active="validators"
          crumbs={crumbs}
          message="loading validator…"
        />
      );
    }
    if (l1EventsQuery.isError) {
      return (
        <DetailEmptyState
          active="validators"
          crumbs={crumbs}
          message="couldn't load this address's L1 staking events"
          onRetry={() => void l1EventsQuery.refetch()}
          retrying={l1EventsQuery.isFetching}
        />
      );
    }
    if (!l1Events?.events.length) {
      return (
        <DetailEmptyState
          active="validators"
          crumbs={crumbs}
          message="validator not found"
        />
      );
    }
    return (
      <L1EventsOnly
        address={attesterAddress}
        crumbs={crumbs}
        l1Events={l1Events}
        unit={unit}
      />
    );
  }

  const status = validatorStatusToDisplay(validator.status);
  const events = l1Events?.events;
  const slashed = events ? slashedTotal(events) : null;
  const eventsTruncated =
    !!l1Events && (l1Events.truncated.state || l1Events.truncated.queue);

  let timelineNote: ReactNode = l1Events
    ? truncatedNote(l1Events.truncated)
    : null;
  if (l1EventsQuery.isPending) {
    timelineNote = "loading L1 staking events…";
  } else if (l1EventsQuery.isError) {
    timelineNote = (
      <>
        couldn't load L1 staking events ·{" "}
        <button
          type="button"
          className="empty-state-retry"
          onClick={() => void l1EventsQuery.refetch()}
        >
          retry
        </button>
      </>
    );
  }

  return (
    <Shell active="validators">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "validators", to: "/validators" },
          {
            label: truncateHashString(validator.attester, 10, 8),
            active: true,
          },
        ]}
      />

      <div className="detail-header">
        <div className="kicker">
          Validator · attester address · last change{" "}
          {ageStr(validator.latestSeenChangeAt)}
        </div>
        <h1 className="sans">Validator</h1>
        <div className="subhash">
          <AddressEtherscanLink address={validator.attester} />
        </div>
        <div className="meta-row">
          <StatusPill status={status} label={VALIDATOR_STATUS_LABELS[status]} />
          <span className="meta-line">
            {status === "left"
              ? "not in the active set"
              : `staked ${formatStake(validator.stake, decimals)} ${symbol}`}{" "}
            · withdrawer{" "}
            <AddressEtherscanLink
              address={validator.withdrawer}
              content={truncateHashString(validator.withdrawer, 10, 8)}
              title="View withdrawer on Etherscan"
            />{" "}
            · first seen {ageStr(validator.firstSeenAt)}
          </span>
        </div>
        {status === "left" && events ? (
          <LatestL1EventNote event={newestStateEvent(events)} unit={unit} />
        ) : null}
      </div>

      <div className="stats-strip">
        <div className="sc">
          <div className="lbl">Stake in active set</div>
          <div className="val">
            {formatStake(validator.stake, decimals, 2)}
            <TokenEtherscanLink
              symbol={symbol}
              address={chainInfo?.l1ContractAddresses?.stakingAssetAddress}
              className="u"
            />
          </div>
          <div className="sub">from the roll call</div>
        </div>
        <div className="sc">
          <div className="lbl">Status</div>
          <div className={`val tone-${status}`}>
            {status === "left" ? "left set" : VALIDATOR_STATUS_LABELS[status]}
          </div>
          <div className="sub">
            {status === "validating"
              ? "in the active set"
              : events?.length
                ? "see the L1 events below"
                : "not listed by the roll call"}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Slashed</div>
          <div className={slashed?.count ? "val tone-red" : "val"}>
            {slashed
              ? slashed.amount > 0n
                ? `−${formatStake(slashed.amount, decimals)}`
                : "0"
              : "—"}
            {slashed?.amount ? <span className="u">{symbol}</span> : null}
          </div>
          <div className="sub">
            {slashed
              ? slashed.count
                ? `${slashed.count} ${slashed.count === 1 ? "slash" : "slashes"} · L1 events`
                : "no slash in its L1 events"
              : "L1 events not available"}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">L1 events</div>
          <div className="val">
            {events
              ? `${fmtNum(events.length)}${eventsTruncated ? "+" : ""}`
              : "—"}
          </div>
          <div className="sub">
            {events
              ? events.length
                ? l1EventsSummary(events)
                : "none found"
              : "not available"}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Identity<span className="tag">validator profile</span>
          </h3>
        </div>
        <div className="kv-grid">
          <DetailField label="Attester" width="wide">
            <AddressEtherscanLink address={validator.attester} />
          </DetailField>
          <DetailField label="Withdrawer" width="wide">
            <AddressEtherscanLink address={validator.withdrawer} />
          </DetailField>
          <DetailField label="Rollup contract" width="wide">
            <AddressEtherscanLink address={validator.rollupAddress} />
          </DetailField>
          <DetailField label="Stake" width="wide">
            {formatStake(validator.stake, decimals, 4)}{" "}
            <TokenEtherscanLink
              symbol={symbol}
              address={chainInfo?.l1ContractAddresses?.stakingAssetAddress}
            />
          </DetailField>
          <DetailField label="First seen" width="wide">
            {toIsoUtc(validator.firstSeenAt)}
          </DetailField>
          <DetailField label="Latest change" width="wide">
            {toIsoUtc(validator.latestSeenChangeAt)}{" "}
            <span className="mute">
              · {ageStr(validator.latestSeenChangeAt)}
            </span>
          </DetailField>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>History</h3>
          {l1Events ? (
            <span className="panel-note">{L1_FINALITY_NOTE}</span>
          ) : null}
        </div>
        <ValidatorTimeline
          entries={timeline}
          emptyMessage="no history yet"
          footer={timelineNote}
        />
      </div>
    </Shell>
  );
};
