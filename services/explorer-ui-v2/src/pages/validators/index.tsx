import { type ChicmozL1ValidatorLatestL1Event } from "@chicmoz-pkg/types";
import { Link } from "@tanstack/react-router";
import { type FC, useMemo, useState } from "react";
import {
  EtherscanAddressLink,
  HiddenUnit,
  Pagination,
  SkeletonRows,
  StatusPill,
  TokenEtherscanLink,
} from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { LatestL1EventNote } from "~/components/validators/latest-l1-event-note";
import {
  useChainInfo,
  useL1L2Validators,
  useL1L2ValidatorsLatestL1Events,
  useValidatorTotals,
} from "~/hooks/api";
import { usePaginated } from "~/hooks/use-paginated";
import { useSortableTable } from "~/hooks/use-sortable-table";
import {
  ageStr,
  fmtNum,
  formatStake,
  getStakingAssetSymbol,
  parseBigIntAsDecimal,
  truncateHashString,
} from "~/lib/utils";
import {
  VALIDATOR_STATUS_LABELS,
  validatorStatusToDisplay,
} from "~/lib/validator-status";

type Filter = "all" | "validating" | "left";

const TABS: { filter: Filter; label: string }[] = [
  { filter: "all", label: "all" },
  { filter: "validating", label: "validating" },
  { filter: "left", label: "left set" },
];

type SortKey = "stake" | "firstSeenAt" | "latestSeenChangeAt";

// At most the latest-event route's attester cap: one request per page.
const PAGE_SIZE = 20;

export const ValidatorsPage: FC = () => {
  const { data: validators, isPending: validatorsLoading } =
    useL1L2Validators();
  const { data: totals } = useValidatorTotals();
  const { data: chainInfo } = useChainInfo();
  const stakingAssetDecimals = chainInfo?.stakingAssetDecimals ?? 18;
  const stakingAssetSymbol = getStakingAssetSymbol(
    chainInfo?.stakingAssetSymbol,
  );
  const stakingAssetAddress =
    chainInfo?.l1ContractAddresses?.stakingAssetAddress;
  const unit = { decimals: stakingAssetDecimals, symbol: stakingAssetSymbol };

  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const { sortKey, sortDir, toggleSort, sortArrow } =
    useSortableTable<SortKey>("stake");

  const counts = useMemo(() => {
    const byFilter: Record<Filter, number> = {
      all: 0,
      validating: 0,
      left: 0,
    };
    for (const v of validators ?? []) {
      byFilter.all++;
      const status = validatorStatusToDisplay(v.status);
      if (status === "validating" || status === "left") {
        byFilter[status]++;
      }
    }
    return byFilter;
  }, [validators]);

  const filtered = useMemo(() => {
    let rows = validators ?? [];
    if (filter !== "all") {
      rows = rows.filter((v) => validatorStatusToDisplay(v.status) === filter);
    }
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter(
        (v) =>
          v.attester.toLowerCase().includes(needle) ||
          v.withdrawer.toLowerCase().includes(needle),
      );
    }
    return [...rows].sort((a, b) => {
      // stake is a bigint; compare as bigint to keep precision.
      if (sortKey === "stake") {
        const d = a.stake > b.stake ? 1 : a.stake < b.stake ? -1 : 0;
        return sortDir === "asc" ? d : -d;
      }
      const av = Number(a[sortKey]);
      const bv = Number(b[sortKey]);
      const d = av > bv ? 1 : av < bv ? -1 : 0;
      return sortDir === "asc" ? d : -d;
    });
  }, [validators, filter, q, sortKey, sortDir]);

  const { page, setPage, paged, totalPages } = usePaginated(
    filtered,
    PAGE_SIZE,
  );

  const latestQuery = useL1L2ValidatorsLatestL1Events(
    paged.map((v) => v.attester),
  );
  // Undefined until this page's answer arrives, and after a failed refresh, so
  // no row states an event, or its absence, from an answer it does not have.
  const latestData = latestQuery.isError ? undefined : latestQuery.data;
  const latestByAttester = useMemo(
    () =>
      latestData
        ? new Map<string, ChicmozL1ValidatorLatestL1Event>(
            latestData.map((e) => [e.attester, e]),
          )
        : undefined,
    [latestData],
  );

  const total = totals?.total ?? validators?.length ?? 0;
  const validating = totals?.validating ?? counts.validating;
  const leftSet = totals ? (totals.statusCounts.EXITING ?? 0) : counts.left;
  const otherStatuses = (totals?.nonValidating ?? total - validating) - leftSet;

  const toStake = (v: { stake: bigint | string | number }) =>
    parseBigIntAsDecimal(v.stake, stakingAssetDecimals);
  const toRawStake = (value: bigint | string | number): bigint => BigInt(value);
  // Stake aggregates are computed server-side on /totals so we don't need to
  // load every validator to render the strip. Fall back to the client-side
  // reduce only if the API hasn't populated them yet (older response cache).
  const totalStakeRaw =
    totals?.totalStake !== undefined
      ? toRawStake(totals.totalStake)
      : (validators ?? []).reduce((s, v) => s + toRawStake(v.stake), 0n);
  const validatingStakeRaw =
    totals?.validatingStake !== undefined
      ? toRawStake(totals.validatingStake)
      : (validators ?? [])
          .filter((v) => validatorStatusToDisplay(v.status) === "validating")
          .reduce((s, v) => s + toRawStake(v.stake), 0n);
  const maxStakeRaw =
    totals?.maxStake !== undefined
      ? toRawStake(totals.maxStake)
      : (validators ?? []).reduce(
          (m, v) => (toRawStake(v.stake) > m ? toRawStake(v.stake) : m),
          0n,
        );
  // Both operands from the source the stake came from: an older /totals has no stake.
  const avgCount =
    totals?.validatingStake !== undefined
      ? totals.validating
      : counts.validating;
  const avgStakeRaw = avgCount ? validatingStakeRaw / BigInt(avgCount) : 0n;
  const totalStake =
    totals?.totalStake !== undefined
      ? parseBigIntAsDecimal(totals.totalStake, stakingAssetDecimals)
      : (validators ?? []).reduce((s, v) => s + toStake(v), 0);
  const validatingStake =
    totals?.validatingStake !== undefined
      ? parseBigIntAsDecimal(totals.validatingStake, stakingAssetDecimals)
      : (validators ?? [])
          .filter((v) => validatorStatusToDisplay(v.status) === "validating")
          .reduce((s, v) => s + toStake(v), 0);
  const maxStake =
    totals?.maxStake !== undefined
      ? parseBigIntAsDecimal(totals.maxStake, stakingAssetDecimals)
      : (validators ?? []).reduce(
          (m, v) => (toStake(v) > m ? toStake(v) : m),
          0,
        );

  return (
    <Shell active="validators">
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "validators", active: true },
        ]}
      />

      <div className="stats-strip">
        <div className="sc">
          <div className="lbl">Total validators</div>
          <div className="val">{fmtNum(total)}</div>
          <div className="sub">
            {fmtNum(validating)} validating · {fmtNum(leftSet)} left set
            {otherStatuses > 0 ? ` · ${fmtNum(otherStatuses)} other` : ""}
          </div>
          {total > 0 && (
            <div className="dist-bar">
              <span
                className="validating"
                style={{ width: `${(validating / total) * 100}%` }}
              />
              <span
                className="non"
                style={{ width: `${((total - validating) / total) * 100}%` }}
              />
            </div>
          )}
        </div>
        <div className="sc">
          <div className="lbl">Total stake</div>
          <div className="val">
            {formatStake(totalStakeRaw, stakingAssetDecimals, 1)}
            <TokenEtherscanLink
              symbol={stakingAssetSymbol}
              address={stakingAssetAddress}
              className="u"
            />
          </div>
          <div className="sub">
            max {formatStake(maxStakeRaw, stakingAssetDecimals, 1)}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Validating stake</div>
          <div className="val">
            {formatStake(validatingStakeRaw, stakingAssetDecimals, 1)}
            <TokenEtherscanLink
              symbol={stakingAssetSymbol}
              address={stakingAssetAddress}
              className="u"
            />
          </div>
          <div className="sub" style={{ color: "var(--green)" }}>
            {totalStake
              ? `${Math.round((validatingStake / totalStake) * 100)}% of total`
              : "—"}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Avg stake</div>
          <div className="val">
            {formatStake(avgStakeRaw, stakingAssetDecimals, 1)}
            <TokenEtherscanLink
              symbol={stakingAssetSymbol}
              address={stakingAssetAddress}
              className="u"
            />
          </div>
          <div className="sub">per validating validator</div>
        </div>
      </div>

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 14,
          gap: 14,
          flexWrap: "wrap",
        }}
      >
        <div className="tabs-pill">
          {TABS.map((tab) => (
            <button
              key={tab.filter}
              className={filter === tab.filter ? "on" : ""}
              onClick={() => {
                setFilter(tab.filter);
                setPage(0);
              }}
            >
              {tab.label}
              <span className="c">{fmtNum(counts[tab.filter])}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Validators<span className="c">· {filtered.length} shown</span>
          </h3>
          <input
            className="search-inline"
            placeholder="filter by attester or withdrawer…"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(0);
            }}
          />
        </div>
        <div className="table-head validator-cols">
          <div className="right">#</div>
          <div>Attester</div>
          <div className="right sortable" onClick={() => toggleSort("stake")}>
            Stake ({stakingAssetSymbol}){sortArrow("stake")}
          </div>
          <div className="right">Status</div>
          <div
            className="right sortable"
            onClick={() => toggleSort("firstSeenAt")}
          >
            First seen{sortArrow("firstSeenAt")}
          </div>
          <div
            className="right sortable"
            onClick={() => toggleSort("latestSeenChangeAt")}
          >
            Last change{sortArrow("latestSeenChangeAt")}
          </div>
        </div>
        <div>
          {validatorsLoading && (
            <SkeletonRows
              count={PAGE_SIZE}
              colsClass="validator-cols"
              cells={6}
            />
          )}
          {paged.map((v, i) => {
            const status = validatorStatusToDisplay(v.status);
            const latest = latestByAttester
              ? (latestByAttester.get(v.attester.toLowerCase()) ?? null)
              : undefined;
            const slash =
              status === "validating" && latest?.eventName === "Slashed" ? (
                <span
                  className="tag-chip tag-chip-slash"
                  title={`latest L1 staking event: slashed, ${ageStr(latest.l1BlockTimestamp)}`}
                >
                  {latest.amount && BigInt(latest.amount) > 0n
                    ? `−${formatStake(latest.amount, stakingAssetDecimals)}`
                    : "slashed"}
                </span>
              ) : null;
            const stake = formatStake(v.stake, stakingAssetDecimals, 1);
            return (
              <div key={v.attester} className="trow validator-cols">
                <span className="rank">{page * PAGE_SIZE + i + 1}</span>
                <span className="addr-cell">
                  <Link
                    to="/validators/$attesterAddress"
                    params={{ attesterAddress: v.attester }}
                    className="addr"
                  >
                    <span className="full">{v.attester}</span>
                    <span className="short">
                      {truncateHashString(v.attester, 6, 4)}
                    </span>
                  </Link>
                  <EtherscanAddressLink
                    content=""
                    endpoint={`/address/${v.attester}`}
                    title="View attester on Etherscan"
                    ariaLabel={`View attester ${v.attester} on Etherscan`}
                  />
                  <span className="m-stake">
                    {stake} {stakingAssetSymbol}
                    {slash}
                  </span>
                </span>
                <span className="stakebar">
                  <span className="bar">
                    <span
                      className="fill"
                      style={{
                        width:
                          maxStake > 0
                            ? `${(toStake(v) / maxStake) * 100}%`
                            : "0%",
                      }}
                    />
                  </span>
                  <span className="v">
                    {stake}
                    <HiddenUnit unit={stakingAssetSymbol} />
                    {slash}
                  </span>
                </span>
                <span className="status-cell">
                  <StatusPill
                    status={status}
                    label={VALIDATOR_STATUS_LABELS[status]}
                  />
                  {status === "left" && latest !== undefined ? (
                    <LatestL1EventNote event={latest} unit={unit} compact />
                  ) : null}
                </span>
                <span className="age">{ageStr(v.firstSeenAt)}</span>
                <span className="age">{ageStr(v.latestSeenChangeAt)}</span>
              </div>
            );
          })}
          {!validatorsLoading && paged.length === 0 && (
            <div className="empty-state">
              {validators ? "no validators match" : "no validators found"}
            </div>
          )}
        </div>
        <Pagination
          page={page}
          totalPages={totalPages}
          onPageChange={(n) => setPage(n)}
        />
      </div>
    </Shell>
  );
};
