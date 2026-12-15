import {
  type ChicmozL1L2ValidatorState,
  type ChicmozL1ValidatorLatestL1Event,
} from "@chicmoz-pkg/types";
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
import { useReactiveTime } from "~/hooks/use-reactive-time";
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
  type ValidatorStatusKey,
  observationText,
  shownExit,
  statusFreshnessText,
  validatorDisplayState,
  validatorStatusKey,
} from "~/lib/validator-status";

type Filter = "all" | ValidatorStatusKey;

const TAB_LABELS: Record<Filter, string> = {
  all: "all",
  validating: "validating",
  exiting: "exiting",
  "exit-pending": "exit pending",
  "not-staked": "not staked",
  left: "left set",
};

const NOT_VALIDATING: ValidatorStatusKey[] = [
  "exiting",
  "exit-pending",
  "not-staked",
  "left",
];

/** States only an L1 read gives: an API that predates reads has none. */
const READ_STATES: Filter[] = ["exiting", "exit-pending", "not-staked"];

type SortKey = "stake" | "firstSeenAt" | "latestSeenChangeAt";

// At most the latest-event route's attester cap: one request per page.
const PAGE_SIZE = 20;

const stakeOf = (v: ChicmozL1L2ValidatorState): bigint => BigInt(v.stake);

export const ValidatorsPage: FC = () => {
  const {
    data: validators,
    isPending: validatorsLoading,
    isError: validatorsFailed,
    isFetching: validatorsFetching,
    refetch: refetchValidators,
  } = useL1L2Validators();
  const { data: totals } = useValidatorTotals();
  const { data: chainInfo } = useChainInfo();
  const now = useReactiveTime(1_000);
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

  // Per displayed state: /totals counts by status, which cannot tell an exit
  // read from L1 from the roll call's "left active set".
  const { counts, servesReads } = useMemo(() => {
    const byFilter: Record<Filter, number> = {
      all: 0,
      validating: 0,
      exiting: 0,
      "exit-pending": 0,
      "not-staked": 0,
      left: 0,
    };
    let reads = false;
    for (const v of validators ?? []) {
      byFilter.all++;
      byFilter[validatorStatusKey(v)]++;
      reads ||= v.statusSource !== undefined;
    }
    return { counts: byFilter, servesReads: reads };
  }, [validators]);

  // A refresh from an API without reads drops their tabs, and their filter.
  const activeFilter: Filter =
    servesReads || !READ_STATES.includes(filter) ? filter : "all";

  const filtered = useMemo(() => {
    let rows = validators ?? [];
    if (activeFilter !== "all") {
      rows = rows.filter((v) => validatorStatusKey(v) === activeFilter);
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
  }, [validators, activeFilter, q, sortKey, sortDir]);

  const { page, setPage, paged, totalPages } = usePaginated(
    filtered,
    PAGE_SIZE,
  );

  const latestQuery = useL1L2ValidatorsLatestL1Events(
    paged.map((v) => v.attester),
  );
  // Undefined until this page's answer arrives, and after a failed refresh.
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

  const total = totals?.total ?? validators?.length;
  // The list and /totals refresh apart, and the list stops at its cap: its
  // buckets stand in for /totals' split only while their counts agree, a check
  // of coverage rather than proof of one snapshot.
  const listCounts =
    validators !== undefined &&
    (totals === undefined ||
      (counts.all === totals.total && counts.validating === totals.validating));
  const breakdown = listCounts
    ? [
        `${fmtNum(counts.validating)} validating`,
        ...NOT_VALIDATING.filter(
          (key) => key === "left" || counts[key] > 0,
        ).map((key) => `${fmtNum(counts[key])} ${TAB_LABELS[key]}`),
      ].join(" · ")
    : totals
      ? `${fmtNum(totals.validating)} validating · ${fmtNum(totals.nonValidating)} not validating`
      : "—";

  const sumStake = (rows: ChicmozL1L2ValidatorState[]) =>
    rows.reduce((sum, v) => sum + stakeOf(v), 0n);
  // Every stake figure from one source, so the share and the average pair like
  // with like: /totals with all its aggregates, else the list's sums (an older
  // /totals). Undefined: neither answered.
  const stakes =
    totals?.totalStake !== undefined &&
    totals.validatingStake !== undefined &&
    totals.maxStake !== undefined
      ? {
          total: totals.totalStake,
          validating: totals.validatingStake,
          max: totals.maxStake,
          validators: totals.validating,
        }
      : validators
        ? {
            total: sumStake(validators),
            validating: sumStake(
              validators.filter((v) => validatorStatusKey(v) === "validating"),
            ),
            max: validators.reduce(
              (m, v) => (stakeOf(v) > m ? stakeOf(v) : m),
              0n,
            ),
            validators: counts.validating,
          }
        : undefined;
  const totalStakeRaw = stakes?.total;
  const validatingStakeRaw = stakes?.validating;
  const maxStakeRaw = stakes?.max;
  const avgStakeRaw =
    stakes &&
    (stakes.validators ? stakes.validating / BigInt(stakes.validators) : 0n);
  const maxStake = parseBigIntAsDecimal(maxStakeRaw, stakingAssetDecimals);
  const stakeValue = (raw: bigint | undefined) =>
    raw === undefined ? (
      "—"
    ) : (
      <>
        {formatStake(raw, stakingAssetDecimals, 1)}
        <TokenEtherscanLink
          symbol={stakingAssetSymbol}
          address={stakingAssetAddress}
          className="u"
        />
      </>
    );
  const rollCallWhen = totals?.rollCall ? observationText(totals.rollCall) : "";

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
          <div className="sub">{breakdown}</div>
          {listCounts && counts.all > 0 ? (
            <div className="dist-bar">
              {(["validating", ...NOT_VALIDATING] as const).map((key) => (
                <span
                  key={key}
                  className={key}
                  style={{ width: `${(counts[key] / counts.all) * 100}%` }}
                />
              ))}
            </div>
          ) : !listCounts && totals && totals.total > 0 ? (
            <div className="dist-bar">
              <span
                className="validating"
                style={{
                  width: `${(totals.validating / totals.total) * 100}%`,
                }}
              />
              <span
                className="non"
                style={{
                  width: `${(totals.nonValidating / totals.total) * 100}%`,
                }}
              />
            </div>
          ) : null}
        </div>
        <div className="sc">
          <div className="lbl">Total stake</div>
          <div className="val">{stakeValue(totalStakeRaw)}</div>
          <div className="sub">
            {maxStakeRaw === undefined
              ? "—"
              : `max ${formatStake(maxStakeRaw, stakingAssetDecimals, 1)}`}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Validating stake</div>
          <div className="val">{stakeValue(validatingStakeRaw)}</div>
          <div className="sub" style={{ color: "var(--green)" }}>
            {totalStakeRaw && validatingStakeRaw !== undefined
              ? `${Number((validatingStakeRaw * 100n + totalStakeRaw / 2n) / totalStakeRaw)}% of total`
              : "—"}
          </div>
        </div>
        <div className="sc">
          <div className="lbl">Avg stake</div>
          <div className="val">{stakeValue(avgStakeRaw)}</div>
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
          {(Object.keys(TAB_LABELS) as Filter[])
            .filter((tab) => servesReads || !READ_STATES.includes(tab))
            .map((tab) => (
              <button
                key={tab}
                className={activeFilter === tab ? "on" : ""}
                onClick={() => {
                  setFilter(tab);
                  setPage(0);
                }}
              >
                {TAB_LABELS[tab]}
                <span className="c">
                  {fmtNum(validators ? counts[tab] : undefined)}
                </span>
              </button>
            ))}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>
            Validators<span className="c">· {filtered.length} shown</span>
          </h3>
          {rollCallWhen ? (
            <span className="validator-fresh">
              active set read {rollCallWhen}
            </span>
          ) : null}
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
            const {
              key: status,
              label,
              unlock,
            } = validatorDisplayState(v, now);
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
            const exit = shownExit(v);
            // A state from an L1 read keeps its date.
            const readAge =
              status !== "validating" &&
              v.statusSource === "l1Read" &&
              v.statusAsOf
                ? ageStr(v.statusAsOf.observedAt)
                : "—";
            const stateLine = [
              exit
                ? `${formatStake(exit.amount, stakingAssetDecimals)} in exit`
                : null,
              unlock ?? null,
              readAge === "—" ? null : `read ${readAge}`,
            ].filter((part) => part !== null);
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
                            ? `${(parseBigIntAsDecimal(v.stake, stakingAssetDecimals) / maxStake) * 100}%`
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
                  <StatusPill status={status} label={label} />
                  {stateLine.length ? (
                    <span
                      className="validator-l1-note"
                      title={statusFreshnessText(v) ?? undefined}
                    >
                      {stateLine.join(" · ")}
                    </span>
                  ) : null}
                  {status !== "validating" && latest !== undefined ? (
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
              {validators?.length ? (
                "no validators match"
              ) : !validators && validatorsFailed ? (
                <>
                  couldn&apos;t load validators ·{" "}
                  <button
                    type="button"
                    className="empty-state-retry"
                    disabled={validatorsFetching}
                    onClick={() => void refetchValidators()}
                  >
                    retry
                  </button>
                </>
              ) : (
                "no validators found"
              )}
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
