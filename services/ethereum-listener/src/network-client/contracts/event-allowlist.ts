import { type AztecContract, type AztecContracts } from "./utils.js";

// An event with a structured handler is published only through it, never also
// as a generic contract event.
const STRUCTURED_EVENT_NAMES = new Set([
  // rollup
  "CheckpointProposed",
  "L2ProofVerified",
  // governance
  "Proposed",
  "VoteCast",
  "ProposalExecuted",
  "ProposalDropped",
  "ConfigurationUpdated",
  "GovernanceProposerUpdated",
  // governanceProposer
  "SignalCast",
  "PayloadSubmittable",
  "PayloadSubmitted",
  // feeJuicePortal
  "DepositToAztecPublic",
]);

const GENERIC_EVENT_ALLOWLIST = {
  rollup: [
    "CheckpointInvalidated",
    "PrunedPending",
    "Deposit",
    "FailedDeposit",
    "WithdrawInitiated",
    "WithdrawInitiatedByAttester",
    "WithdrawFinalized",
    "Slashed",
    "ValidatorQueued",
  ],
  registry: ["CanonicalRollupUpdated"],
  inbox: [],
  outbox: [],
  feeJuicePortal: ["FeesDistributed"],
  governance: [],
  governanceProposer: [],
} satisfies Record<keyof AztecContracts, string[]>;

/** The events of one contract that are published as generic contract events, live and finalized. */
export const getGenericEventNames = (
  name: keyof AztecContracts,
  contract: AztecContract,
): string[] => {
  const abiEventNames = new Set(
    contract.abi
      .filter((item) => item.type === "event" && typeof item.name === "string")
      .map((item) => (item as { name: string }).name),
  );
  return GENERIC_EVENT_ALLOWLIST[name].filter(
    (eventName) =>
      abiEventNames.has(eventName) && !STRUCTURED_EVENT_NAMES.has(eventName),
  );
};
