import { ethAddressSchema } from "@chicmoz-pkg/types";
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
import { ValidatorExitPanel } from "~/components/validators/validator-exit-panel";
import { ValidatorTimeline } from "~/components/validators/validator-timeline";
import {
  useChainInfo,
  useL1L2Validator,
  useL1L2ValidatorHistory,
  useL1L2ValidatorL1Events,
} from "~/hooks/api";
import { lookupLoading } from "~/hooks/api/utils";
import { useReactiveTime } from "~/hooks/use-reactive-time";
import {
  ageStr,
  cn,
  fmtNum,
  formatStake,
  getStakingAssetSymbol,
  toIsoUtc,
  truncateHashString,
} from "~/lib/utils";
import {
  statusFreshnessText,
  validatorDisplayState,
  validatorStatusKey,
} from "~/lib/validator-status";
import {
  buildValidatorTimeline,
  foldQueueRuns,
  formatTokenExact,
  l1EventsSummary,
  l1ReadTimelineItem,
  newestStateEvent,
  slashedTotal,
} from "~/lib/validator-timeline";
import { L1EventsOnly } from "./l1-events-only";
import { L1_FINALITY_NOTE, truncatedNote } from "./notes";

const L1_EVENTS_STATE_SUBS = {
  pending: "loading…",
  failed: "couldn't load",
  absent: "L1 events not available",
};

const plural = (n: number, one: string, many: string) =>
  `${fmtNum(n)} ${n === 1 ? one : many}`;

export const ValidatorDetailPage: FC = () => {
  const { attesterAddress: param = "" } = useParams({ strict: false });
  // Only an address reaches the lookups, which put it in a request path.
  const validAddress = ethAddressSchema.safeParse(param).success;
  const attesterAddress = validAddress ? param : "";
  const validatorQuery = useL1L2Validator(attesterAddress);
  const { data: validator, isError, isFetching, refetch } = validatorQuery;
  // Asked for in parallel: an address without a validator may still have events.
  const l1EventsQuery = useL1L2ValidatorL1Events(attesterAddress);
  const historyQuery = useL1L2ValidatorHistory(attesterAddress);
  const { data: chainInfo } = useChainInfo();
  const decimals = chainInfo?.stakingAssetDecimals ?? 18;
  const symbol = getStakingAssetSymbol(chainInfo?.stakingAssetSymbol);
  const unit = useMemo(() => ({ decimals, symbol }), [decimals, symbol]);
  const now = useReactiveTime(1_000);
  // A failed refresh keeps the old answer; nothing is stated from it.
  const l1Events = l1EventsQuery.isError ? undefined : l1EventsQuery.data;
  const history = historyQuery.isError ? undefined : historyQuery.data;
  const statusKey = validator ? validatorStatusKey(validator) : undefined;
  const timeline = useMemo(
    () =>
      foldQueueRuns(
        buildValidatorTimeline(
          history ?? [],
          l1Events?.events ?? [],
          unit,
          validator && statusKey
            ? l1ReadTimelineItem(validator, statusKey, unit)
            : null,
        ),
      ),
    [history, l1Events, unit, validator, statusKey],
  );

  const crumbs = [
    { label: "aztec-scan", to: "/" },
    { label: "validators", to: "/validators" },
    { label: truncateHashString(param, 10, 8), active: true },
  ];
  if (!validAddress) {
    return (
      <DetailEmptyState
        active="validators"
        crumbs={crumbs}
        message="not an L1 address"
      />
    );
  }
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
    // A cached empty answer is not "not found" until its refresh settles.
    if (
      l1EventsQuery.isPending ||
      (!l1Events?.events.length &&
        l1EventsQuery.isFetching &&
        !l1EventsQuery.isFetchedAfterMount)
    ) {
      return (
        <DetailEmptyState
          active="validators"
          crumbs={crumbs}
          message="loading validator…"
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

  const {
    key: status,
    label: statusLabel,
    unlock,
  } = validatorDisplayState(validator, now);
  const fromRead = validator.statusSource === "l1Read";
  // The API sends an exit only with an L1 read.
  const exit = fromRead ? validator.exit : undefined;
  const freshness = statusFreshnessText(validator);
  const exitAmount = exit
    ? `${formatTokenExact(String(exit.amount), decimals)} ${symbol}`
    : null;
  const stakeLine = exit
    ? [
        `exit of ${exitAmount}`,
        unlock,
        exit.isRecipient ? null : "no recipient named",
      ]
        .filter((part) => part)
        .join(" · ")
    : status === "validating"
      ? `staked ${formatStake(validator.stake, decimals)} ${symbol}`
      : status === "not-staked" && fromRead
        ? "nothing staked"
        : "not in the active set";
  const events = l1Events?.events;
  const eventsTruncated =
    !!l1Events && (l1Events.truncated.state || l1Events.truncated.queue);
  // Null: the API predates the L1 staking timeline.
  const eventsState = l1EventsQuery.isPending
    ? "pending"
    : l1EventsQuery.isError
      ? "failed"
      : l1Events === null
        ? "absent"
        : null;

  let slashValue: ReactNode = "—";
  let slashSub = eventsState ? L1_EVENTS_STATE_SUBS[eventsState] : "";
  let slashTone = "val";
  if (l1Events) {
    const { count, amount, unknown } = slashedTotal(l1Events.events);
    const listedOnly = l1Events.truncated.state ? "in the events listed" : null;
    if (count === 0) {
      slashValue = "0";
      slashSub = listedOnly
        ? `none ${listedOnly}`
        : "no slash in its L1 events";
    } else {
      slashTone = "val tone-red";
      if (amount > 0n) {
        slashValue = (
          <>
            −{formatStake(amount, decimals)}
            <span className="u">{symbol}</span>
          </>
        );
      } else if (unknown < count) {
        slashValue = "0";
      }
      slashSub = [
        plural(count, "slash", "slashes"),
        unknown === count
          ? "amount unknown"
          : unknown > 0
            ? `${plural(unknown, "amount", "amounts")} unknown`
            : null,
        listedOnly,
      ]
        .filter((part) => part !== null)
        .join(" · ");
    }
  }

  const retry = (label: string, onClick: () => void) => (
    <>
      couldn't load {label} ·{" "}
      <button type="button" className="empty-state-retry" onClick={onClick}>
        retry
      </button>
    </>
  );
  const timelineNotes: ReactNode[] = [];
  if (historyQuery.isPending) {
    timelineNotes.push("loading the roll-call history…");
  } else if (historyQuery.isError) {
    timelineNotes.push(
      retry("the roll-call history", () => void historyQuery.refetch()),
    );
  }
  if (l1EventsQuery.isPending) {
    timelineNotes.push("loading L1 staking events…");
  } else if (l1EventsQuery.isError) {
    timelineNotes.push(
      retry("L1 staking events", () => void l1EventsQuery.refetch()),
    );
  } else if (l1Events) {
    timelineNotes.push(truncatedNote(l1Events.truncated));
  }
  const timelineFooter = timelineNotes
    .filter(Boolean)
    .map((note, i) => <div key={i}>{note}</div>);
  // A source still loading or failed has its own line in the footer.
  const bothAnswered = historyQuery.isSuccess && l1EventsQuery.isSuccess;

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
          <StatusPill status={status} label={statusLabel} />
          <span className="meta-line">
            {stakeLine} · withdrawer{" "}
            <AddressEtherscanLink
              address={validator.withdrawer}
              content={truncateHashString(validator.withdrawer, 10, 8)}
              title="View withdrawer on Etherscan"
            />{" "}
            · first seen {ageStr(validator.firstSeenAt)}
          </span>
        </div>
        {status !== "validating" && events ? (
          <LatestL1EventNote event={newestStateEvent(events)} unit={unit} />
        ) : null}
        {freshness ? (
          <div
            className={cn(
              "validator-fresh",
              fromRead && "validator-fresh-read",
            )}
          >
            {freshness}
          </div>
        ) : null}
      </div>

      <div className="stats-strip">
        <div className="sc">
          <div className="lbl">
            {fromRead ? "Stake" : "Stake in active set"}
          </div>
          <div className="val">
            {formatStake(validator.stake, decimals, 2)}
            <TokenEtherscanLink
              symbol={symbol}
              address={chainInfo?.l1ContractAddresses?.stakingAssetAddress}
              className="u"
            />
          </div>
          <div className="sub">
            {fromRead ? "from the L1 read" : "from the roll call"}
          </div>
        </div>
        {exit ? (
          <div className="sc">
            <div className="lbl">In exit</div>
            <div className={`val tone-${status}`}>
              {formatStake(exit.amount, decimals, 2)}
              <span className="u">{symbol}</span>
            </div>
            <div className="sub">{unlock}</div>
          </div>
        ) : (
          <div className="sc">
            <div className="lbl">Status</div>
            <div className={`val tone-${status}`}>
              {status === "left" ? "left set" : statusLabel}
            </div>
            <div className="sub">
              {status === "validating"
                ? "in the active set"
                : status === "not-staked" && fromRead
                  ? "no stake and no open exit"
                  : events?.length
                    ? "see the L1 events below"
                    : "per the roll call"}
            </div>
          </div>
        )}
        <div className="sc">
          <div className="lbl">Slashed</div>
          <div className={slashTone}>{slashValue}</div>
          <div className="sub">{slashSub}</div>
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
              : eventsState === "absent"
                ? "not available"
                : eventsState
                  ? L1_EVENTS_STATE_SUBS[eventsState]
                  : ""}
          </div>
        </div>
      </div>

      {exit && validator.statusAsOf && unlock ? (
        <ValidatorExitPanel
          exit={exit}
          asOf={validator.statusAsOf}
          unlock={unlock}
          unit={unit}
          stakingAssetAddress={
            chainInfo?.l1ContractAddresses?.stakingAssetAddress
          }
        />
      ) : null}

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
            {exitAmount ? (
              <span className="mute"> · {exitAmount} in exit</span>
            ) : null}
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
          emptyMessage={bothAnswered ? "no history yet" : undefined}
          footer={timelineFooter.length > 0 ? timelineFooter : null}
        />
      </div>
    </Shell>
  );
};
