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
// Constructed: pending copies of the log before and after a reorg moved its
// transaction to the next block, at the same log index.
const BEFORE_REORG: Copy = { ...AS_STRING, isFinalized: false };
const AFTER_REORG: Copy = {
  ...AS_NUMBER,
  isFinalized: false,
  l1BlockHash: `0x${"ab".repeat(32)}`,
  l1BlockNumber: Number(EVENT.l1BlockNumber) + 1,
  l1BlockTimestamp: Number(EVENT.l1BlockTimestamp) + 12_000,
};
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

  it("holds every field of a copy from another block, in the row the first copy made", async () => {
    await send(AFTER_REORG);
    const afterReorgAlone = await row();
    await clear();
    await send(BEFORE_REORG);
    const { id } = await row();
    await send(AFTER_REORG);
    expect(await row()).toEqual({ ...afterReorgAlone, id });
  });

  // Catches NULL arguments compared with `<>`, which no copy would replace.
  it("reads a copy without arguments, is not rewritten by it again, and takes a copy's arguments", async () => {
    await send(WITHOUT_ARGS);
    const written = await version();
    await send(WITHOUT_ARGS);
    expect(await version()).toBe(written);
    const events = await read();
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty("eventArgs");
    await send(AS_STRING);
    expect((await row()).eventArgs).toEqual(AS_STRING.eventArgs);
  });
});
