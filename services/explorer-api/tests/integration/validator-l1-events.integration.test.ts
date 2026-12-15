import { deliver } from "@chicmoz/test-harness";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

// Constructed throughout. Event arguments carry addresses in mixed case, as
// viem decodes them; the attester is asked for in upper case.
const hex = (pair: string) => `0x${pair.repeat(20)}`;
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const { registryAddress: REGISTRY, rollupAddress: CURRENT } =
  chainInfoEvent.chainInfo.l1ContractAddresses;
/** Known only from a CanonicalRollupUpdated of the chain-info registry. */
const EARLIER = hex("eF");
/** Known only from a roll call that placed a validator in it; stored in mixed case. */
const ROLL_CALL_ROLLUP = hex("cD");
/** Named canonical by a contract that is not the registry. */
const UNKNOWN = hex("d3");
/** Named canonical by the registry in a copy that is not finalized. */
const UNFINALIZED = hex("a7");
const A = hex("aB");
const B = hex("bC");
const C = hex("c1");
const WITHDRAWER = hex("57");
const RECIPIENT = hex("9e");
const ASKED_A = `0x${A.slice(2).toUpperCase()}`;
const AMOUNT = "200000000000000000000000";

let nextLogIndex = 0;
const frame = (
  eventName: string,
  eventArgs: Record<string, unknown>,
  block: number,
  {
    emitter = CURRENT,
    isFinalized = true,
    txHash = word(0x10000 + nextLogIndex),
    logIndex = nextLogIndex,
    timestamp = 1_790_000_000_000 + block * 12_000,
  }: {
    emitter?: string;
    isFinalized?: boolean;
    txHash?: string;
    logIndex?: number | null;
    timestamp?: number;
  } = {},
) => {
  nextLogIndex++;
  return {
    l1BlockNumber: block,
    l1BlockHash: word(block),
    l1BlockTimestamp: timestamp,
    l1ContractAddress: emitter,
    l1TransactionHash: txHash,
    l1LogIndex: logIndex,
    isFinalized,
    eventName,
    eventArgs,
  };
};

const FRAMES = [
  frame("CanonicalRollupUpdated", { instance: EARLIER, version: "6" }, 10, {
    emitter: REGISTRY,
  }),
  frame("CanonicalRollupUpdated", { instance: UNKNOWN, version: "9" }, 11, {
    emitter: hex("f4"),
  }),
  frame("CanonicalRollupUpdated", { instance: UNFINALIZED, version: "8" }, 12, {
    emitter: REGISTRY,
    isFinalized: false,
  }),
  frame("Deposit", { attester: A, withdrawer: WITHDRAWER, amount: AMOUNT }, 100, {
    emitter: EARLIER,
  }),
  // Stored before integers travelled as decimal strings: a JSON number.
  frame(
    "Slashed",
    { attester: A.toLowerCase(), amount: 2 ** 53 + 1, withdrawer: "0x1234" },
    200,
    { txHash: "0x1234" },
  ),
  frame(
    "WithdrawInitiated",
    { attester: A, recipient: RECIPIENT, amount: AMOUNT },
    300,
    { emitter: ROLL_CALL_ROLLUP },
  ),
  frame("Deposit", { attester: A, withdrawer: WITHDRAWER, amount: AMOUNT }, 400, {
    isFinalized: false,
  }),
  frame("Slashed", { attester: A, amount: "1" }, 500, { emitter: UNKNOWN }),
  frame("Slashed", { attester: A, amount: "1" }, 600, { emitter: UNFINALIZED }),
  ...Array.from({ length: 60 }, (_, i) =>
    frame("FailedDeposit", { attester: A, withdrawer: WITHDRAWER }, 1000 + i),
  ),
  // Shares a block with a queue event, and has no log index, as legacy rows may.
  frame(
    "WithdrawInitiatedByAttester",
    { attester: A, withdrawer: WITHDRAWER, amount: AMOUNT },
    1030,
    { logIndex: null },
  ),
  // A time the schema cannot serve, on the newest block.
  frame("Slashed", { attester: A, amount: "1" }, 2000, { timestamp: -1 }),
  frame("Deposit", { attester: B, withdrawer: WITHDRAWER, amount: AMOUNT }, 150),
  // A log index the schema cannot serve, ordered ahead of the one above.
  frame("Slashed", { attester: B, amount: "1" }, 150, { logIndex: 2 ** 60 }),
];
const sent = (eventName: string, block: number) => {
  const found = FRAMES.find(
    (copy) => copy.eventName === eventName && copy.l1BlockNumber === block,
  );
  if (!found) {
    throw new Error(`no ${eventName} at ${block}`);
  }
  const { l1BlockNumber, l1BlockTimestamp, l1LogIndex, l1TransactionHash } =
    found;
  return {
    eventName,
    l1BlockNumber: String(l1BlockNumber),
    l1BlockTimestamp,
    l1LogIndex,
    l1TransactionHash,
    isFinalized: true,
  };
};

type Event = Record<string, unknown> & {
  eventName: string;
  l1BlockNumber: string;
};
const LATEST = "/l1/l2-validators/l1-events-latest";

// Real Postgres and the mounted router: the attester is a jsonb expression
// matched by partial indexes, and the latest route shares a prefix with
// the attester route.
describe("a validator's L1 staking events", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    const { l1GenericContractEventHandler } = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1L2ValidatorTable, l1L2ValidatorRollupAddress } = await import(
      "../../src/svcs/database/schema/l1/l2-validator.js"
    );
    await deliver(chainInfoHandler, chainInfoEvent);
    for (const copy of FRAMES) {
      await deliver(
        l1GenericContractEventHandler,
        copy as unknown as ChicmozMessageBusPayload,
      );
    }
    await getDb().insert(l1L2ValidatorTable).values({ attester: A, firstSeenAt: 1 });
    await getDb()
      .insert(l1L2ValidatorRollupAddress)
      .values([
        { attesterAddress: A, rollupAddress: ROLL_CALL_ROLLUP, timestamp: 1 },
        { attesterAddress: A, rollupAddress: CURRENT, timestamp: 2 },
      ]);
  });

  afterAll(async () => {
    await api?.close();
  });

  // Catches a row it must not list, a field it must not serve, and queue
  // entries displacing or misplacing state-changing ones.
  it("lists finalized state-changing events and, capped apart, queue events from known rollups only", async () => {
    const res = await api.request.get(`/l1/l2-validators/${ASKED_A}/l1-events`);
    expect(res.status).toBe(200);
    const { events, truncated } = res.body as {
      events: Event[];
      truncated: unknown;
    };
    expect(truncated).toEqual({ state: false, queue: true });
    const queue = Array.from({ length: 50 }, (_, i) => [
      "FailedDeposit",
      String(1059 - i),
    ]);
    expect(
      events.map(({ eventName, l1BlockNumber }) => [eventName, l1BlockNumber]),
    ).toEqual([
      ...queue.slice(0, 30),
      ["WithdrawInitiatedByAttester", "1030"],
      ...queue.slice(30),
      ["WithdrawInitiated", "300"],
      ["Slashed", "200"],
      ["Deposit", "100"],
    ]);
    const state = events.filter(({ eventName }) => eventName !== "FailedDeposit");
    expect(state).toEqual([
      {
        ...sent("WithdrawInitiatedByAttester", 1030),
        l1ContractAddress: CURRENT,
        amount: AMOUNT,
        counterparty: WITHDRAWER,
      },
      {
        ...sent("WithdrawInitiated", 300),
        l1ContractAddress: ROLL_CALL_ROLLUP.toLowerCase(),
        amount: AMOUNT,
        counterparty: RECIPIENT,
      },
      {
        ...sent("Slashed", 200),
        l1ContractAddress: CURRENT,
        l1TransactionHash: null,
      },
      {
        ...sent("Deposit", 100),
        l1ContractAddress: EARLIER.toLowerCase(),
        amount: AMOUNT,
        counterparty: WITHDRAWER,
      },
    ]);
  });

  // Catches a rollup move, which no L1 event records, missing from the history.
  it("lists the validator's rollup changes in its history", async () => {
    const res = await api.request.get(`/l1/l2-validators/${A}/history`);
    expect(res.status).toBe(200);
    expect(
      (res.body as [string, string, string][]).filter(
        ([, field]) => field === "rollupAddress",
      ),
    ).toEqual([
      [new Date(2).toISOString(), "rollupAddress", CURRENT],
      [new Date(1).toISOString(), "rollupAddress", ROLL_CALL_ROLLUP],
    ]);
  });

  // Catches a queue entry or an unservable row taken for the newest event,
  // and a malformed or oversized attester list accepted.
  it("gives each named attester's newest finalized state-changing event, and refuses a bad list", async () => {
    const res = await api.request.get(
      `${LATEST}?attesters=${[C, B, ASKED_A].join(",")}`,
    );
    expect(res.status).toBe(200);
    expect(
      (res.body as (Event & { attester: string })[]).map(
        ({ attester, eventName, l1BlockNumber }) => [
          attester,
          eventName,
          l1BlockNumber,
        ],
      ),
    ).toEqual([
      [A.toLowerCase(), "WithdrawInitiatedByAttester", "1030"],
      [B.toLowerCase(), "Deposit", "150"],
    ]);
    const tooMany = Array.from(
      { length: 51 },
      (_, i) => `0x${(0x100 + i).toString(16).padStart(40, "0")}`,
    ).join(",");
    for (const query of [
      `attesters=${tooMany}`,
      `attesters=${A}&attesters=${B}`,
      `attesters=${A},`,
    ]) {
      expect((await api.request.get(`${LATEST}?${query}`)).status, query).toBe(
        400,
      );
    }
  });
});
