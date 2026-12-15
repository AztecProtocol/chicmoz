import {
  ChicmozChainInfo,
  ChicmozL1FeeJuicePortalDeposit,
  ChicmozL1GenericContractEvent,
  ChicmozL1L2BlockProposedMessage,
  ChicmozL1L2ProofVerifiedMessage,
  ChicmozL1L2Validator,
  ChicmozL1GovernanceSignalCast,
  ChicmozL1GovernancePayloadSubmittable,
  ChicmozL1GovernancePayloadSubmitted,
  ChicmozL1GovernanceProposed,
  ChicmozL1GovernanceVoteCast,
  ChicmozL1GovernanceProposalExecuted,
  ChicmozL1GovernanceProposalDropped,
  ChicmozL1GovernanceConfigUpdated,
  ChicmozL1GovernanceProposerUpdated,
  EthAddress,
  L1NetworkId,
  L2NetworkId,
} from "@chicmoz-pkg/types";
import { type KafkaNamespaced, withKafkaNamespace } from "./namespace.js";

export type ConnectedToL1Event = {
  something: string;
};

export type NewL1Event = {
  contractAddress: EthAddress;
  l1BlockNumber: number;
  data: unknown;
};

/**
 * The full active set of one rollup, read at one finalized L1 block: a
 * validator of that rollup the set omits has left it. Per-validator updates
 * travel as `L1ValidatorUpdateEvent`.
 */
export type L1L2ValidatorEvent = {
  validators: (Omit<ChicmozL1L2Validator, "stake"> & { stake: string })[];
  /**
   * The rollup the set was read from, which an empty set cannot name. With
   * `observedAt`, or both absent (producers before them).
   */
  rollupAddress?: EthAddress;
  /**
   * The producer's time of the read, in ms; every validator's
   * `latestSeenChangeAt` equals it.
   */
  observedAt?: number;
  /**
   * The finalized L1 block the set was read at, in decimal. Absent from
   * producers before it.
   */
  l1BlockNumber?: string;
};

/**
 * One attester's view on one rollup, read at a finalized L1 block after a
 * finalized staking event named the attester. Keyed by the lowercase
 * attester. A consumer orders two views of one attester and rollup by
 * `l1BlockNumber`, then `observedAt`: delivery order says nothing.
 */
export type L1ValidatorUpdateEvent = {
  rollupAddress: EthAddress;
  attester: EthAddress;
  /** The producer's time, in ms, when it read `l1BlockNumber` as finalized. */
  observedAt: number;
  /** The finalized L1 block the view was read at, in decimal. */
  l1BlockNumber: string;
  /** The rollup's status: 0 NONE, 1 VALIDATING, 2 ZOMBIE, 3 EXITING. */
  status: 0 | 1 | 2 | 3;
  /** Base units, in decimal. */
  effectiveBalance: string;
  withdrawer: EthAddress;
  /** Present iff `status` is 2 or 3. */
  exit: {
    /** Base units, in decimal. */
    amount: string;
    /** Unix ms. */
    exitableAt: number;
    recipientOrWithdrawer: EthAddress;
    /** True iff `status` is 3. */
    isRecipient: boolean;
  } | null;
};

export type StakingAssetInfoEvent = {
  chainInfo: ChicmozChainInfo;
};

export type L1GovernanceUriRequestEvent = {
  requestId: string;
  requestedAt: number;
  reason: "startup" | "cadence" | "manual";
  proposals: Array<{
    proposalId: string;
    proposalAddress: EthAddress;
    l1BlockNumber: bigint;
  }>;
  maxProposals?: number;
};

export type L1GovernanceUriResolvedEvent = {
  requestId?: string;
  proposalId: string;
  proposalAddress: EthAddress;
  uri: string | null;
  resolvedAt: number;
  error?: string;
};

export type L1Topic = KafkaNamespaced<
  `${L2NetworkId}_${L1NetworkId}__${keyof L1_MESSAGES}`
>;

export function generateL1TopicName(
  l2NetworkId: L2NetworkId,
  l1NetworkId: L1NetworkId,
  topic: keyof L1_MESSAGES,
): L1Topic {
  return withKafkaNamespace(`${l2NetworkId}_${l1NetworkId}__${topic}`);
}

export type L1_MESSAGES = {
  CONNECTED_TO_L1_EVENT: ConnectedToL1Event;
  NEW_L1_EVENT: NewL1Event;
  L1_L2_VALIDATOR_EVENT: L1L2ValidatorEvent;
  L1_VALIDATOR_UPDATE_EVENT: L1ValidatorUpdateEvent;
  L1_L2_BLOCK_PROPOSED_EVENT: ChicmozL1L2BlockProposedMessage;
  L1_L2_PROOF_VERIFIED_EVENT: ChicmozL1L2ProofVerifiedMessage;
  L1_GENERIC_CONTRACT_EVENT: ChicmozL1GenericContractEvent;
  STAKING_ASSET_INFO_EVENT: StakingAssetInfoEvent;
  L1_FEE_JUICE_PORTAL_DEPOSIT_EVENT: ChicmozL1FeeJuicePortalDeposit;
  // Governance events
  L1_GOVERNANCE_SIGNAL_CAST_EVENT: ChicmozL1GovernanceSignalCast;
  L1_GOVERNANCE_PAYLOAD_SUBMITTABLE_EVENT: ChicmozL1GovernancePayloadSubmittable;
  L1_GOVERNANCE_PAYLOAD_SUBMITTED_EVENT: ChicmozL1GovernancePayloadSubmitted;
  L1_GOVERNANCE_PROPOSED_EVENT: ChicmozL1GovernanceProposed;
  L1_GOVERNANCE_VOTE_CAST_EVENT: ChicmozL1GovernanceVoteCast;
  L1_GOVERNANCE_PROPOSAL_EXECUTED_EVENT: ChicmozL1GovernanceProposalExecuted;
  L1_GOVERNANCE_PROPOSAL_DROPPED_EVENT: ChicmozL1GovernanceProposalDropped;
  L1_GOVERNANCE_CONFIG_UPDATED_EVENT: ChicmozL1GovernanceConfigUpdated;
  L1_GOVERNANCE_PROPOSER_UPDATED_EVENT: ChicmozL1GovernanceProposerUpdated;
  L1_GOVERNANCE_URI_REQUEST_EVENT: L1GovernanceUriRequestEvent;
  L1_GOVERNANCE_URI_RESOLVED_EVENT: L1GovernanceUriResolvedEvent;
};

export type L1Payload = L1_MESSAGES[keyof L1_MESSAGES];
