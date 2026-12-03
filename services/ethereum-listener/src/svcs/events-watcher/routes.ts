import { type AbiEvent, type Hex, decodeEventLog, toEventSelector } from "viem";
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
} from "../../network-client/contracts/callbacks/index.js";
import { getGenericEventNames } from "../../network-client/contracts/event-allowlist.js";
import {
  type AztecContract,
  type AztecContracts,
} from "../../network-client/contracts/utils.js";
import { type CheckedLog } from "./raw-logs.js";

type DecodedLog = onLogsLogs[number] & {
  /** The block's time in seconds, when the node sent it. */
  blockTimestamp?: Hex;
};

export type LiveRoute = {
  contractName: keyof AztecContracts;
  eventName: string;
  /** Published as a generic contract event rather than through its own handler. */
  generic: boolean;
  abiEvent: AbiEvent;
  handle: (log: DecodedLog) => Promise<void>;
};

export type LiveRoutes = {
  /** By `routeKey` of the log's address and first topic. */
  byKey: Map<string, LiveRoute>;
  /** Every routed address, lower-cased, once. */
  addresses: Hex[];
  /** Every routed first topic, once. */
  topics: Hex[];
};

// Live delivery stores no height: the finalized poller owns the stored ones.
const LIVE = {
  isFinalized: false,
  updateHeight: () => undefined,
  storeHeight: () => Promise.resolve(),
};

type CallbacksFactory = (args: typeof LIVE) => {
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

export const routeKey = (address: string, topic0: string) =>
  `${address.toLowerCase()} ${topic0.toLowerCase()}`;

/**
 * One handler per (contract address, event) of the structured events and of
 * each contract's generic events. Throws when two would share a key: each log
 * must reach exactly one handler.
 */
export const buildLiveRoutes = (contracts: AztecContracts): LiveRoutes => {
  const byKey = new Map<string, LiveRoute>();
  const add = (
    contractName: keyof AztecContracts,
    eventName: string,
    generic: boolean,
    handle: LiveRoute["handle"],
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
    const key = routeKey(contract.address, toEventSelector(abiEvent));
    if (byKey.has(key)) {
      throw new Error(`two live routes for ${contractName} ${eventName}`);
    }
    byKey.set(key, { contractName, eventName, generic, abiEvent, handle });
  };
  for (const [contractName, eventName, callbacks] of structured()) {
    const { onLogs } = callbacks(LIVE);
    add(contractName, eventName, false, (log) => onLogs([log] as never));
  }
  for (const [contractName, contract] of Object.entries(contracts) as [
    keyof AztecContracts,
    AztecContract,
  ][]) {
    for (const eventName of getGenericEventNames(contractName, contract)) {
      add(contractName, eventName, true, (log) =>
        genericOnLogs({ ...LIVE, logs: [log] }),
      );
    }
  }
  const keys = [...byKey.keys()].map((key) => key.split(" ") as [Hex, Hex]);
  return {
    byKey,
    addresses: [...new Set(keys.map(([address]) => address))],
    topics: [...new Set(keys.map(([, topic]) => topic))],
  };
};

/**
 * The log as viem's log reads hand it to a handler, built from its checked
 * fields, with its event's name and arguments. Throws when the log does not
 * match the route's event exactly.
 */
export const decodeRoutedLog = (
  route: LiveRoute,
  log: CheckedLog,
): DecodedLog => {
  const { eventName, args } = decodeEventLog({
    abi: [route.abiEvent],
    data: log.data,
    // viem matches the selector in lowercase only; the node may answer in
    // either case.
    topics: log.topics.map((topic) => topic.toLowerCase()) as [Hex, ...Hex[]],
    strict: true,
  });
  return {
    address: log.address,
    blockHash: log.blockHash,
    blockNumber: log.blockNumber,
    ...(log.blockTimestamp === undefined
      ? {}
      : { blockTimestamp: log.blockTimestamp }),
    data: log.data,
    logIndex: Number(log.logIndex),
    removed: false,
    topics: log.topics as [Hex, ...Hex[]],
    transactionHash: log.transactionHash,
    transactionIndex: Number(log.transactionIndex),
    args: args as Record<string, unknown>,
    eventName,
  } as DecodedLog;
};
