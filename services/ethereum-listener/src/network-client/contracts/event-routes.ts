import {
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
  toEventSelector,
} from "viem";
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
import {
  isValidatorStateEvent,
  publishValidatorUpdates,
} from "./callbacks/validator-updates.js";
import { getGenericEventNames } from "./event-allowlist.js";
import { type AztecContract, type AztecContracts } from "./utils.js";

/** How a batch of logs is delivered: finalized or not, and its height hooks. */
export type DeliveryArgs = {
  isFinalized: boolean;
  updateHeight: (height: bigint) => void;
  storeHeight: () => Promise<void>;
  /**
   * The finalized block the finalized pass reads up to, and the listener's
   * time when it read that block number. Set by that pass only.
   */
  finalizedHead?: { blockNumber: bigint; observedAt: number };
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

/** The logs the contract's `getEvents[eventName]` resolves to. */
type EventLogs<C extends keyof AztecContracts, E extends string> =
  AztecContracts[C]["getEvents"] extends Record<
    E,
    (...args: never[]) => Promise<infer Logs>
  >
    ? Logs
    : never;

type StructuredRoute = {
  contractName: keyof AztecContracts;
  eventName: string;
  callbacks: (args: DeliveryArgs) => {
    onLogs: (logs: never) => Promise<void>;
  };
};

/** A structured route; its callbacks must take that event's own logs. */
const structuredRoute = <
  C extends keyof AztecContracts,
  E extends keyof AztecContracts[C]["getEvents"] & string,
>(
  contractName: C,
  eventName: E,
  callbacks: (args: DeliveryArgs) => {
    onLogs: (logs: EventLogs<C, E>) => Promise<void>;
  },
): StructuredRoute => ({ contractName, eventName, callbacks });

// A function, not a constant: the callbacks modules import each other, so
// their bindings may be unset while this module loads.
const structured = (): StructuredRoute[] => [
  structuredRoute(
    "rollup",
    "CheckpointProposed",
    l2BlockProposedEventCallbacks,
  ),
  structuredRoute("rollup", "L2ProofVerified", l2ProofVerifiedEventCallbacks),
  structuredRoute(
    "feeJuicePortal",
    "DepositToAztecPublic",
    depositToAztecPublicEventCallbacks,
  ),
  structuredRoute("governance", "Proposed", proposedEventCallbacks),
  structuredRoute("governance", "VoteCast", voteCastEventCallbacks),
  structuredRoute(
    "governance",
    "ProposalExecuted",
    proposalExecutedEventCallbacks,
  ),
  structuredRoute(
    "governance",
    "ProposalDropped",
    proposalDroppedEventCallbacks,
  ),
  structuredRoute(
    "governance",
    "ConfigurationUpdated",
    configurationUpdatedEventCallbacks,
  ),
  structuredRoute(
    "governance",
    "GovernanceProposerUpdated",
    governanceProposerUpdatedEventCallbacks,
  ),
  structuredRoute("governanceProposer", "SignalCast", signalCastEventCallbacks),
  structuredRoute(
    "governanceProposer",
    "PayloadSubmittable",
    payloadSubmittableEventCallbacks,
  ),
  structuredRoute(
    "governanceProposer",
    "PayloadSubmitted",
    payloadSubmittedEventCallbacks,
  ),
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
    const { abi, address }: { abi: Abi; address: Address } =
      contracts[contractName];
    const abiEvent = abi.find(
      (item): item is AbiEvent =>
        item.type === "event" && item.name === eventName,
    );
    if (abiEvent === undefined) {
      throw new Error(`the ${contractName} ABI has no event ${eventName}`);
    }
    const topic0 = toEventSelector(abiEvent);
    const key = routeKey(address, topic0);
    if (routes.has(key)) {
      throw new Error(`two routes for ${contractName} ${eventName}`);
    }
    routes.set(key, {
      contractName,
      address,
      eventName,
      generic,
      abiEvent,
      topic0,
      deliver,
    });
  };
  for (const { contractName, eventName, callbacks } of structured()) {
    // Decoded against this route's own event, so they are its event's logs,
    // which `structuredRoute` checked its callbacks take.
    add(contractName, eventName, false, (logs, args) =>
      callbacks(args).onLogs(logs as never),
    );
  }
  for (const [contractName, contract] of Object.entries(contracts) as [
    keyof AztecContracts,
    AztecContract,
  ][]) {
    for (const eventName of getGenericEventNames(contractName, contract)) {
      const readsValidators =
        contractName === "rollup" && isValidatorStateEvent(eventName);
      add(contractName, eventName, true, (logs, args) =>
        genericOnLogs({
          ...args,
          logs,
          // Before the height: a failed read or publish keeps the batch's
          // height, so the next pass reads its attesters again.
          storeHeight: readsValidators
            ? async () => {
                await publishValidatorUpdates(contract.address, logs, args);
                await args.storeHeight();
              }
            : args.storeHeight,
        }),
      );
    }
  }
  return [...routes.values()];
};
