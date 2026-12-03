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

const readGovernanceAddresses = async (
  registry: Address,
  at: { blockNumber: bigint } | { blockTag: "latest" },
): Promise<GovernanceAddresses> => {
  const client = getPublicHttpClient();
  const governance = await getTypedContract(
    RegistryAbi,
    registry,
    client,
  ).read.getGovernance(at);
  const governanceProposer = await getTypedContract(
    GovernanceAbi,
    governance,
    client,
  ).read.governanceProposer(at);
  return { governance, governanceProposer };
};

/**
 * Both reads at the node's finalized block, as the cache outlives them and
 * must not keep an address a reorg takes back; never below a block the
 * poller has stored, which a node whose finalized block lags, before or after
 * a restart, would answer with an address replaced since.
 */
const readFinalizedGovernanceAddresses = async (registry: Address) => {
  const [finalized, stored] = await Promise.all([
    getLatestFinalizedHeight(),
    dbControllers.getMaxFinalizedHeight(),
  ]);
  return readGovernanceAddresses(registry, {
    blockNumber: finalized > stored ? finalized : stored,
  });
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
      addresses: readFinalizedGovernanceAddresses(registry),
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

type StoredL1Contracts = Awaited<
  ReturnType<typeof dbControllers.getL1Contracts>
>;

const contractsOf = (
  stored: StoredL1Contracts,
  { governance, governanceProposer }: GovernanceAddresses,
): AztecContracts => {
  const publicClient = getPublicHttpClient();
  return {
    rollup: getTypedContract(
      RollupAbi,
      stored.rollupAddress as Address,
      publicClient,
    ),
    registry: getTypedContract(
      RegistryAbi,
      stored.registryAddress as Address,
      publicClient,
    ),
    inbox: getTypedContract(
      InboxAbi,
      stored.inboxAddress as Address,
      publicClient,
    ),
    outbox: getTypedContract(
      OutboxAbi,
      stored.outboxAddress as Address,
      publicClient,
    ),
    feeJuicePortal: getTypedContract(
      FeeJuicePortalAbi,
      stored.feeJuicePortalAddress as Address,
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

/** The stored contracts, and the governance addresses as finalized and kept. */
export const getL1Contracts = async (): Promise<AztecContracts> => {
  const stored = await dbControllers.getL1Contracts();
  return contractsOf(
    stored,
    await getGovernanceAddresses(stored.registryAddress as Address),
  );
};

/**
 * The stored contracts, and the governance addresses the latest block names,
 * read now and not kept: the live loop follows the head.
 */
export const getLiveL1Contracts = async (): Promise<AztecContracts> => {
  const stored = await dbControllers.getL1Contracts();
  return contractsOf(
    stored,
    await readGovernanceAddresses(stored.registryAddress as Address, {
      blockTag: "latest",
    }),
  );
};

/** The attester snapshot at the finalized block, of the stored rollup alone. */
export const getAttestersView = async () => {
  const { rollupAddress } = await dbControllers.getL1Contracts();
  const latestHeight = await getLatestFinalizedHeight();
  return queryStakingStateAndEmitUpdates({
    rollupAddress: rollupAddress as Address,
    latestHeight,
  });
};
