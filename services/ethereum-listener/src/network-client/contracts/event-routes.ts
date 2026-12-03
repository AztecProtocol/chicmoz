import { type AbiEvent, type Address, type Hex, toEventSelector } from "viem";
import {
  configurationUpdatedEventCallbacks,
  depositToAztecPublicEventCallbacks,
  genericOnLogs,
  governanceProposerUpdatedEventCallbacks,
  l2BlockProposedEventCallbacks,
  l2ProofVerifiedEventCallbacks,
  type onLogsLogs,
  payloadSubmittableEventCallbacks,
  payloadSubmittedEventCallbacks,
  proposalDroppedEventCallbacks,
  proposalExecutedEventCallbacks,
  proposedEventCallbacks,
  signalCastEventCallbacks,
  voteCastEventCallbacks,
} from "./callbacks/index.js";
import { getGenericEventNames } from "./event-allowlist.js";
import { type AztecContract, type AztecContracts } from "./utils.js";

/** How a batch of logs is delivered: finalized or not, and its height hooks. */
export type DeliveryArgs = {
  isFinalized: boolean;
  updateHeight: (height: bigint) => void;
  storeHeight: () => Promise<void>;
};

/**
 * One L1 event of one contract and its handler, live and finalized. `deliver`
 * takes the event's logs as viem decodes them against `abiEvent`; it calls
 * `storeHeight` once every log of the batch is handled.
 */
export type EventRoute = {
  contractName: keyof AztecContracts;
  /** As `getL1Contracts` gives it: the stored heights are keyed by it. */
  address: Address;
  eventName: string;
  /** Published as a generic contract event rather than through its own handler. */
  generic: boolean;
  abiEvent: AbiEvent;
  /** The event's selector, its logs' first topic. */
  topic0: Hex;
  deliver: (logs: onLogsLogs, args: DeliveryArgs) => Promise<void>;
};

type CallbacksFactory = (args: DeliveryArgs) => {
  onLogs: (logs: never) => Promise<void>;
};

// A function, not a constant: the callbacks modules import each other, so
// their bindings may be unset while this module loads.
const structured = (): [keyof AztecContracts, string, CallbacksFactory][] => [
  ["rollup", "CheckpointProposed", l2BlockProposedEventCallbacks],
  ["rollup", "L2ProofVerified", l2ProofVerifiedEventCallbacks],
  [
    "feeJuicePortal",
    "DepositToAztecPublic",
    depositToAztecPublicEventCallbacks,
  ],
  ["governance", "Proposed", proposedEventCallbacks],
  ["governance", "VoteCast", voteCastEventCallbacks],
  ["governance", "ProposalExecuted", proposalExecutedEventCallbacks],
  ["governance", "ProposalDropped", proposalDroppedEventCallbacks],
  ["governance", "ConfigurationUpdated", configurationUpdatedEventCallbacks],
  [
    "governance",
    "GovernanceProposerUpdated",
    governanceProposerUpdatedEventCallbacks,
  ],
  ["governanceProposer", "SignalCast", signalCastEventCallbacks],
  [
    "governanceProposer",
    "PayloadSubmittable",
    payloadSubmittableEventCallbacks,
  ],
  ["governanceProposer", "PayloadSubmitted", payloadSubmittedEventCallbacks],
];

/** Lower-cased, so the address case a node answers in does not matter. */
export const routeKey = (address: string, topic0: string) =>
  `${address.toLowerCase()} ${topic0.toLowerCase()}`;

/**
 * Every routed event: the structured events and each contract's generic
 * events. Throws when two would share an address and selector: each log must
 * reach exactly one handler.
 */
export const buildEventRoutes = (contracts: AztecContracts): EventRoute[] => {
  const routes = new Map<string, EventRoute>();
  const add = (
    contractName: keyof AztecContracts,
    eventName: string,
    generic: boolean,
    deliver: EventRoute["deliver"],
  ) => {
    const contract: AztecContract = contracts[contractName];
    const abiEvent = (
      contract.abi as readonly { type: string; name?: string }[]
    ).find((item) => item.type === "event" && item.name === eventName) as
      | AbiEvent
      | undefined;
    if (abiEvent === undefined) {
      throw new Error(`the ${contractName} ABI has no event ${eventName}`);
    }
    const topic0 = toEventSelector(abiEvent);
    const key = routeKey(contract.address, topic0);
    if (routes.has(key)) {
      throw new Error(`two routes for ${contractName} ${eventName}`);
    }
    routes.set(key, {
      contractName,
      address: contract.address,
      eventName,
      generic,
      abiEvent,
      topic0,
      deliver,
    });
  };
  for (const [contractName, eventName, callbacks] of structured()) {
    // The logs are decoded against this route's own event.
    add(contractName, eventName, false, (logs, args) =>
      callbacks(args).onLogs(logs as never),
    );
  }
  for (const [contractName, contract] of Object.entries(contracts) as [
    keyof AztecContracts,
    AztecContract,
  ][]) {
    for (const eventName of getGenericEventNames(contractName, contract)) {
      add(contractName, eventName, true, (logs, args) =>
        genericOnLogs({ ...args, logs }),
      );
    }
  }
  return [...routes.values()];
};
