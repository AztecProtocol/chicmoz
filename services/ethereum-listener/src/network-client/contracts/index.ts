import {
  FeeJuicePortalAbi,
  GovernanceAbi,
  GovernanceProposerAbi,
  InboxAbi,
  OutboxAbi,
  RegistryAbi,
  RollupAbi,
} from "@aztec-foundation/l1-artifacts";
import { type Address } from "viem";
import { controllers as dbControllers } from "../../svcs/database/index.js";
import {
  getLatestFinalizedHeight,
  getPublicHttpClient,
} from "../client/index.js";
import { type AztecContracts, getTypedContract } from "./utils.js";
import { queryStakingStateAndEmitUpdates } from "../client/get-attester-view.js";

type GovernanceAddresses = { governance: Address; governanceProposer: Address };

/** Backstop for a change no handled event announces, such as the registry's owner. */
export const GOVERNANCE_ADDRESSES_TTL_MS = 60 * 60 * 1000;

/** Events after which the governance addresses are read again. */
export const GOVERNANCE_ADDRESS_EVENTS = new Set([
  "registry CanonicalRollupUpdated",
  "governance GovernanceProposerUpdated",
]);

let governanceAddresses:
  | {
      registry: string;
      expiresAt: number;
      addresses: Promise<GovernanceAddresses>;
    }
  | undefined;

/**
 * Read at the finalized block: the cache outlives the read, so it must not
 * keep an address that a reorg can take back.
 */
const readGovernanceAddresses = async (
  registry: Address,
): Promise<GovernanceAddresses> => {
  const client = getPublicHttpClient();
  const governance = await getTypedContract(
    RegistryAbi,
    registry,
    client,
  ).read.getGovernance({ blockTag: "finalized" });
  const governanceProposer = await getTypedContract(
    GovernanceAbi,
    governance,
    client,
  ).read.governanceProposer({ blockTag: "finalized" });
  return { governance, governanceProposer };
};

/**
 * The registry's governance and its proposer, read once per registry and
 * kept for GOVERNANCE_ADDRESSES_TTL_MS; callers meanwhile share one read, and
 * a failed read is not kept.
 */
const getGovernanceAddresses = (registry: Address) => {
  const now = Date.now();
  if (
    governanceAddresses === undefined ||
    governanceAddresses.registry !== registry.toLowerCase() ||
    now >= governanceAddresses.expiresAt
  ) {
    const entry = {
      registry: registry.toLowerCase(),
      expiresAt: now + GOVERNANCE_ADDRESSES_TTL_MS,
      addresses: readGovernanceAddresses(registry),
    };
    entry.addresses.catch(() => {
      if (governanceAddresses === entry) {
        governanceAddresses = undefined;
      }
    });
    governanceAddresses = entry;
  }
  return governanceAddresses.addresses;
};

/** The next `getL1Contracts` reads the governance addresses again. */
export const forgetGovernanceAddresses = () => {
  governanceAddresses = undefined;
};

export const getL1Contracts = async (): Promise<AztecContracts> => {
  const dbContracts = await dbControllers.getL1Contracts();
  const publicClient = getPublicHttpClient();
  const registryAddress = dbContracts.registryAddress as Address;
  const { governance, governanceProposer } =
    await getGovernanceAddresses(registryAddress);

  return {
    rollup: getTypedContract(
      RollupAbi,
      dbContracts.rollupAddress as Address,
      publicClient,
    ),
    registry: getTypedContract(RegistryAbi, registryAddress, publicClient),
    inbox: getTypedContract(
      InboxAbi,
      dbContracts.inboxAddress as Address,
      publicClient,
    ),
    outbox: getTypedContract(
      OutboxAbi,
      dbContracts.outboxAddress as Address,
      publicClient,
    ),
    feeJuicePortal: getTypedContract(
      FeeJuicePortalAbi,
      dbContracts.feeJuicePortalAddress as Address,
      publicClient,
    ),
    governance: getTypedContract(GovernanceAbi, governance, publicClient),
    governanceProposer: getTypedContract(
      GovernanceProposerAbi,
      governanceProposer,
      publicClient,
    ),
  };
};

export const getAttestersView = async () => {
  const contracts = await getL1Contracts();
  const latestHeight = await getLatestFinalizedHeight();
  return queryStakingStateAndEmitUpdates({
    contracts,
    latestHeight,
  });
};
