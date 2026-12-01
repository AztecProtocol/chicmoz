import { type ChicmozSearchResults } from "@chicmoz-pkg/types";

export type SearchDestination = {
  label: string;
  href: string;
  params: Record<string, string>;
};

export const getSearchResultCount = (
  results: ChicmozSearchResults["results"],
): number => {
  return Object.values(results).reduce(
    (count, group) => count + group.length,
    0,
  );
};

type SearchBlock = ChicmozSearchResults["results"]["blocks"][number];

/**
 * The blocks a decimal query matched, by what matched: its height and its
 * slot. A block of both is in both; undefined for any other query.
 */
export const blocksByNumberMatch = (
  query: string,
  blocks: readonly SearchBlock[],
): { atHeight: SearchBlock[]; inSlot: SearchBlock[] } | undefined => {
  if (!/^\d+$/.test(query)) {
    return undefined;
  }
  const number = BigInt(query);
  return {
    atHeight: blocks.filter((block) => BigInt(block.blockNumber) === number),
    inSlot: blocks.filter((block) => BigInt(block.slotNumber) === number),
  };
};

/**
 * The block route's parameter for a block `searchPhrase` matched: its hash
 * unless the phrase was a number, since a hash can match an orphaned block,
 * whose height opens the canonical block there.
 */
export const blockRouteParam = (
  block: SearchBlock,
  searchPhrase: string,
): string =>
  /^\d+$/.test(searchPhrase) ? String(block.blockNumber) : block.hash;

/** The page of the one match; undefined unless exactly one thing matched. */
export const getSingleSearchDestination = ({
  searchPhrase,
  results,
}: ChicmozSearchResults): SearchDestination | undefined => {
  if (getSearchResultCount(results) !== 1) {
    return undefined;
  }

  const [block] = results.blocks;
  if (block) {
    const blockNumber = blockRouteParam(block, searchPhrase);
    return {
      label: "block",
      href: `/blocks/${blockNumber}`,
      params: { blockNumber },
    };
  }

  const [checkpoint] = results.checkpoints;
  if (checkpoint) {
    return {
      label: "checkpoint",
      href: `/checkpoints/${checkpoint.checkpointNumber}`,
      params: { checkpointNumber: String(checkpoint.checkpointNumber) },
    };
  }

  const [epoch] = results.epochs;
  if (epoch) {
    return {
      label: "epoch",
      href: `/epochs/${epoch.epochNumber}`,
      params: { epochNumber: String(epoch.epochNumber) },
    };
  }

  const [txEffect] = results.txEffects;
  if (txEffect) {
    return {
      label: "tx-effect",
      href: `/tx-effects/${txEffect.txHash}`,
      params: { hash: txEffect.txHash },
    };
  }

  const [pendingTx] = results.pendingTx;
  if (pendingTx) {
    return {
      label: "pending tx",
      href: `/tx-effects/${pendingTx.txHash}`,
      params: { hash: pendingTx.txHash },
    };
  }

  const [droppedTx] = results.droppedTx;
  if (droppedTx) {
    return {
      label: "dropped tx",
      href: `/tx-effects/${droppedTx.txHash}`,
      params: { hash: droppedTx.txHash },
    };
  }

  const [contractInstance] = results.contractInstances;
  if (contractInstance) {
    return {
      label: "contract instance",
      href: `/contracts/instances/${contractInstance.address}`,
      params: { address: contractInstance.address },
    };
  }

  const [contractClass] = results.registeredContractClasses;
  if (contractClass) {
    return {
      label: "contract class",
      href: `/contracts/classes/${contractClass.contractClassId}/versions/${contractClass.version}`,
      params: {
        id: contractClass.contractClassId,
        version: String(contractClass.version),
      },
    };
  }

  const [validator] = results.validators;
  if (validator) {
    return {
      label: "validator",
      href: `/validators/${validator.validatorAddress}`,
      params: { attesterAddress: validator.validatorAddress },
    };
  }

  const [account] = results.accounts;
  if (account) {
    return {
      label: "account",
      href: `/address/${account.address}`,
      params: { address: account.address },
    };
  }

  return undefined;
};
