import { type ChicmozSearchResults } from "@chicmoz-pkg/types";
import { Link, useSearch as useRouteSearch } from "@tanstack/react-router";
import { type FC, type ReactNode, useEffect } from "react";
import { DetailField, HashCell } from "~/components/common";
import { ConsoleHead, Shell } from "~/components/layout";
import { useSearch } from "~/hooks/api";
import {
  blockRouteParam,
  blocksByNumberMatch,
  getSearchResultCount,
  getSingleSearchDestination,
} from "~/lib/search-results";
import { fmtNum } from "~/lib/utils";

type SearchResultSectionProps = {
  title: string;
  count: number;
  children: ReactNode;
};

type SearchResultLinkProps = {
  label: string;
  meta?: string;
  details?: ReactNode;
  to: string;
  params: Record<string, string>;
} & (
  | { value: string; number?: never }
  | { number: bigint | number; value?: never }
);

type SearchBlock = ChicmozSearchResults["results"]["blocks"][number];

/** What the API's search matches, by the shape of the query. */
const SearchHelp: FC = () => (
  <div className="panel">
    <div className="panel-head">
      <h3>What you can search</h3>
    </div>
    <div className="kv-grid search-help">
      <DetailField label="A number" width="wide">
        block height · slot · checkpoint · epoch
      </DetailField>
      <DetailField label="A hash or address" width="wide">
        block · tx (mined, pending or dropped) · contract instance · contract
        class · validator · account
      </DetailField>
      <DetailField label="Shortcut" width="wide">
        press <kbd>/</kbd> on any page to jump to the search box
      </DetailField>
    </div>
  </div>
);

const SearchResultSection: FC<SearchResultSectionProps> = ({
  title,
  count,
  children,
}) => (
  <div className="panel search-results-panel">
    <div className="panel-head">
      <h3>
        {title}
        <span className="c">{count}</span>
      </h3>
    </div>
    {count > 0 ? children : <div className="empty-state">no matches</div>}
  </div>
);

const SearchResultLink: FC<SearchResultLinkProps> = ({
  label,
  meta,
  details,
  to,
  params,
  value,
  number,
}) => (
  <Link className="trow search-result-row" to={to} params={params}>
    <span className="search-result-kind">{label}</span>
    {value === undefined ? (
      <span className="h">
        <span className="pfx">#</span>
        {fmtNum(number)}
      </span>
    ) : (
      <HashCell value={value} />
    )}
    <span className="search-result-details">{details}</span>
    <span className="search-result-meta">{meta}</span>
  </Link>
);

const BlockResultLink: FC<{ block: SearchBlock; searchPhrase: string }> = ({
  block,
  searchPhrase,
}) => (
  <SearchResultLink
    label="block"
    to="/blocks/$blockNumber"
    params={{ blockNumber: blockRouteParam(block, searchPhrase) }}
    value={block.hash}
    details={
      <>
        <span>block #{fmtNum(block.blockNumber)}</span>
        <span>slot #{fmtNum(block.slotNumber)}</span>
      </>
    }
  />
);

/** A decimal query's matches, one group for each thing the number can be. */
const NumberResults: FC<{
  atHeight: SearchBlock[];
  inSlot: SearchBlock[];
  search: ChicmozSearchResults;
}> = ({ atHeight, inSlot, search: { searchPhrase, results } }) => (
  <div className="search-results-grid">
    <SearchResultSection title="As a block height" count={atHeight.length}>
      {atHeight.map((block) => (
        <BlockResultLink
          key={block.hash}
          block={block}
          searchPhrase={searchPhrase}
        />
      ))}
    </SearchResultSection>
    <SearchResultSection title="As a slot" count={inSlot.length}>
      {inSlot.map((block) => (
        <BlockResultLink
          key={block.hash}
          block={block}
          searchPhrase={searchPhrase}
        />
      ))}
    </SearchResultSection>
    <SearchResultSection
      title="As a checkpoint"
      count={results.checkpoints.length}
    >
      {results.checkpoints.map(({ checkpointNumber }) => (
        <SearchResultLink
          key={checkpointNumber.toString()}
          label="checkpoint"
          to="/checkpoints/$checkpointNumber"
          params={{ checkpointNumber: checkpointNumber.toString() }}
          number={checkpointNumber}
        />
      ))}
    </SearchResultSection>
    <SearchResultSection title="As an epoch" count={results.epochs.length}>
      {results.epochs.map(({ epochNumber }) => (
        <SearchResultLink
          key={epochNumber}
          label="epoch"
          to="/epochs/$epochNumber"
          params={{ epochNumber: String(epochNumber) }}
          number={epochNumber}
        />
      ))}
    </SearchResultSection>
  </div>
);

export const SearchResultsPage: FC = () => {
  const { q }: { q?: string } = useRouteSearch({ strict: false });
  const query = q?.trim() ?? "";
  const { data, isLoading, isError } = useSearch(query, query.length > 0);
  const singleDestination = data ? getSingleSearchDestination(data) : undefined;

  useEffect(() => {
    if (!singleDestination) {
      return;
    }

    window.location.replace(singleDestination.href);
  }, [singleDestination]);

  const totalResults = data ? getSearchResultCount(data.results) : 0;
  const numberMatches = data
    ? blocksByNumberMatch(query, data.results.blocks)
    : undefined;

  return (
    <Shell>
      <ConsoleHead
        crumbs={[
          { label: "aztec-scan", to: "/" },
          { label: "search", active: true },
        ]}
      />

      <div className="detail-header">
        <div>
          <div className="kicker">Search results</div>
          <h1 className="search-query-title">{query || "empty query"}</h1>
          {query && (
            <div className="hash">
              {isLoading
                ? "searching…"
                : isError
                  ? "search failed"
                  : `${totalResults} result${totalResults === 1 ? "" : "s"}`}
            </div>
          )}
        </div>
      </div>

      {!query ? (
        <SearchHelp />
      ) : isLoading ? (
        <div className="panel">
          <div className="empty-state">searching…</div>
        </div>
      ) : isError || !data ? (
        <div className="panel">
          <div className="empty-state">search failed</div>
        </div>
      ) : singleDestination ? (
        <div className="panel">
          <div className="empty-state">opening the only result…</div>
        </div>
      ) : totalResults === 0 ? (
        <div className="panel">
          <div className="empty-state">no results found</div>
        </div>
      ) : numberMatches ? (
        <NumberResults {...numberMatches} search={data} />
      ) : (
        <div className="search-results-grid">
          <SearchResultSection
            title="Blocks"
            count={data.results.blocks.length}
          >
            {data.results.blocks.map((block) => (
              <BlockResultLink
                key={block.hash}
                block={block}
                searchPhrase={data.searchPhrase}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Tx effects"
            count={data.results.txEffects.length}
          >
            {data.results.txEffects.map((txEffect) => (
              <SearchResultLink
                key={txEffect.txHash}
                label="tx-effect"
                meta={txEffect.partOfBlockWithHash ? "mined" : undefined}
                to="/tx-effects/$hash"
                params={{ hash: txEffect.txHash }}
                value={txEffect.txHash}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Pending txs"
            count={data.results.pendingTx.length}
          >
            {data.results.pendingTx.map((tx) => (
              <SearchResultLink
                key={tx.txHash}
                label="pending"
                to="/tx-effects/$hash"
                params={{ hash: tx.txHash }}
                value={tx.txHash}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Dropped txs"
            count={data.results.droppedTx.length}
          >
            {data.results.droppedTx.map((tx) => (
              <SearchResultLink
                key={tx.txHash}
                label="dropped"
                to="/tx-effects/$hash"
                params={{ hash: tx.txHash }}
                value={tx.txHash}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Contract instances"
            count={data.results.contractInstances.length}
          >
            {data.results.contractInstances.map((instance) => (
              <SearchResultLink
                key={instance.address}
                label="instance"
                to="/contracts/instances/$address"
                params={{ address: instance.address }}
                value={instance.address}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Contract classes"
            count={data.results.registeredContractClasses.length}
          >
            {data.results.registeredContractClasses.map((contractClass) => (
              <SearchResultLink
                key={`${contractClass.contractClassId}-${contractClass.version}`}
                label={`class v${contractClass.version}`}
                to="/contracts/classes/$id/versions/$version"
                params={{
                  id: contractClass.contractClassId,
                  version: String(contractClass.version),
                }}
                value={contractClass.contractClassId}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Validators"
            count={data.results.validators.length}
          >
            {data.results.validators.map((validator) => (
              <SearchResultLink
                key={validator.validatorAddress}
                label="validator"
                to="/validators/$attesterAddress"
                params={{ attesterAddress: validator.validatorAddress }}
                value={validator.validatorAddress}
              />
            ))}
          </SearchResultSection>

          <SearchResultSection
            title="Accounts"
            count={data.results.accounts.length}
          >
            {data.results.accounts.map((account) => (
              <SearchResultLink
                key={account.address}
                label="account"
                meta="activity"
                to="/address/$address"
                params={{ address: account.address }}
                value={account.address}
              />
            ))}
          </SearchResultSection>
        </div>
      )}
    </Shell>
  );
};
