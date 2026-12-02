import { deliver } from "@chicmoz/test-harness";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { producerFrameData } from "./support/recorded-blocks.js";

type Copy = Record<string, unknown>;
type Stored = { id: string; eventArgs: unknown; version: string };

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

describe("a generic L1 contract event across copies of its log", () => {
  let api: ExplorerApiForTest;
  let send: (copy: Copy) => Promise<void>;
  let stored: () => Promise<Stored>;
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
    send = async (copy) =>
      deliver(l1GenericContractEventHandler, copy as ChicmozMessageBusPayload);
    // `xmin` is the transaction that wrote the row's current version.
    stored = async () => {
      const rows = await getDb()
        .select({
          id: table.id,
          eventArgs: table.eventArgs,
          version: sql<string>`xmin::text`,
        })
        .from(table);
      expect(rows).toHaveLength(1);
      return rows[0];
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

  it("holds the arguments of the latest copy, in the row the first copy made", async () => {
    await send(AS_NUMBER);
    const first = await stored();
    expect(first.eventArgs).toEqual(AS_NUMBER.eventArgs);
    await send(AS_STRING);
    const { id, eventArgs } = await stored();
    expect({ id, eventArgs }).toEqual({
      id: first.id,
      eventArgs: AS_STRING.eventArgs,
    });
  });

  it("is not rewritten by a copy with the same arguments", async () => {
    await send(AS_STRING);
    const first = await stored();
    await send(AS_STRING);
    expect(await stored()).toEqual(first);
  });
});
