import { deliver } from "@chicmoz/test-harness";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { type ChicmozL1GenericContractEvent } from "@chicmoz-pkg/types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { producerFrameData } from "./support/recorded-blocks.js";

type Copy = Record<string, unknown>;

const EVENT = producerFrameData(
  "rollup-validator-queued",
  "L1_GENERIC_CONTRACT_EVENT",
  "ethereum-listener",
) as Copy;
// Constructed: copies of the recorded log with one more argument, 2^53 + 1,
// first as a number, which rounds it, then as its decimal string.
const withAmount = (amount: number | string): Copy => ({
  ...EVENT,
  eventArgs: { ...(EVENT.eventArgs as Copy), amount },
});
const AS_NUMBER = withAmount(2 ** 53 + 1);
const AS_STRING = withAmount((2n ** 53n + 1n).toString());
const PENDING: Copy = { ...AS_STRING, isFinalized: false };
// Constructed: the next block, where a reorg can move the log's transaction
// at the same log index.
const ANOTHER_BLOCK: Copy = {
  l1BlockHash: `0x${"ab".repeat(32)}`,
  l1BlockNumber: Number(EVENT.l1BlockNumber) + 1,
  l1BlockTimestamp: Number(EVENT.l1BlockTimestamp) + 12_000,
};
// What a later pending copy changes: each field alone, then the whole block.
// Constructed: another event name, which no copy of one log carries.
const CHANGES: Copy[] = [
  ...Object.entries(ANOTHER_BLOCK).map(([key, value]) => ({ [key]: value })),
  { eventName: "AnotherEvent" },
  { eventArgs: AS_NUMBER.eventArgs },
  ANOTHER_BLOCK,
];
// Undefined, as the producer sends it: BSON drops the field.
const WITHOUT_ARGS: Copy = { ...EVENT, eventArgs: undefined };

describe("a generic L1 contract event across copies of its log", () => {
  let api: ExplorerApiForTest;
  let send: (copy: Copy) => Promise<void>;
  let row: () => Promise<Copy>;
  let version: () => Promise<string>;
  let read: () => Promise<ChicmozL1GenericContractEvent[]>;
  let clear: () => Promise<void>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { l1GenericContractEventHandler } = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { sql } = await import("drizzle-orm");
    const { l1GenericContractEventTable: table } = await import(
      "../../src/svcs/database/schema/l1/generic-contract-event.js"
    );
    ({ get: read } = await import(
      "../../src/svcs/database/controllers/l1/generic-contract-event/get.js"
    ));
    send = async (copy) =>
      deliver(l1GenericContractEventHandler, copy as ChicmozMessageBusPayload);
    row = async () => {
      const rows = await getDb().select().from(table);
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    // The transaction that wrote the row's current version.
    version = async () => {
      const [{ xmin }] = await getDb()
        .select({ xmin: sql<string>`xmin::text` })
        .from(table);
      return xmin;
    };
    clear = async () => {
      await getDb().delete(table);
    };
  });

  beforeEach(async () => {
    await clear();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("holds the arguments of the latest delivered copy, in the row the first copy made", async () => {
    await send(AS_NUMBER);
    const { id } = await row();
    for (const copy of [AS_STRING, AS_NUMBER]) {
      await send(copy);
      const { id: storedId, eventArgs } = await row();
      expect({ id: storedId, eventArgs }).toEqual({
        id,
        eventArgs: copy.eventArgs,
      });
    }
  });

  // One field at a time: a column left out of the update or of the comparison
  // fails its own case.
  it("holds every field a later copy changes, in the row the first copy made", async () => {
    for (const change of CHANGES) {
      const copy = { ...PENDING, ...change };
      await clear();
      await send(copy);
      const alone = await row();
      await clear();
      await send(PENDING);
      const { id } = await row();
      await send(copy);
      expect(await row(), JSON.stringify(change)).toEqual({ ...alone, id });
    }
  });

  // Catches stored arguments kept for a copy without them, and NULL compared
  // with `<>`, which no copy would replace.
  it("takes and reads a later copy without arguments, then one with them, and is not rewritten by an identical copy", async () => {
    await send(AS_STRING);
    await send(WITHOUT_ARGS);
    const events = await read();
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty("eventArgs");
    const withoutArgs = await version();
    await send(WITHOUT_ARGS);
    expect(await version()).toBe(withoutArgs);
    await send(AS_STRING);
    expect((await row()).eventArgs).toEqual(AS_STRING.eventArgs);
    const [restored] = await read();
    expect(restored.eventArgs).toEqual(AS_STRING.eventArgs);
    const withArgs = await version();
    await send(AS_STRING);
    expect(await version()).toBe(withArgs);
  });
});
