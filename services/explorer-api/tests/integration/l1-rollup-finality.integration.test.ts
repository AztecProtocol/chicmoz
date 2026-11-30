import { deliver } from "@chicmoz/test-harness";
import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { type PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { producerFrameData } from "./support/recorded-blocks.js";

type Schema = typeof import("../../src/svcs/database/schema/index.js");

const l1Frame = (name: string, eventType: string) =>
  producerFrameData(name, eventType, "ethereum-listener") as Record<
    string,
    unknown
  >;
const CASES = [
  {
    row: "proposal",
    handler: "l1L2BlockProposedHandler",
    frame: l1Frame("checkpoint-proposed-33600", "L1_L2_BLOCK_PROPOSED_EVENT"),
    table: (s: Schema): PgTable => s.l1L2BlockProposedTable,
  },
  {
    row: "proof",
    handler: "l1L2ProofVerifiedHandler",
    frame: l1Frame("proof-verified-33608", "L1_L2_PROOF_VERIFIED_EVENT"),
    table: (s: Schema): PgTable => s.l1L2ProofVerifiedTable,
  },
];
// Constructed: a block the live copy is replayed from after a reorg.
const REORGED_OUT_BLOCK_HASH = `0x${"ab".repeat(32)}`;

// The live watcher redelivers a log, also after the finalized poller's copy.
describe("a live L1 rollup event never un-finalizes its row", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  it.each(CASES)("$row", async ({ handler: name, frame, table: tableOf }) => {
    const handler = (
      (await import(
        "../../src/events/received/on-l1-rollup-contract-events.js"
      )) as Record<string, EventHandler>
    )[name];
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const table = tableOf(
      await import("../../src/svcs/database/schema/index.js"),
    );
    const send = async (copy: Record<string, unknown>) =>
      deliver(handler, { ...frame, ...copy } as ChicmozMessageBusPayload);
    const rows = async () => getDb().select().from(table);

    await send({ isFinalized: false });
    expect(await rows()).toMatchObject([{ isFinalized: false }]);
    await send({ isFinalized: true });
    const finalized = await rows();
    expect(finalized).toMatchObject([
      { isFinalized: true, l1BlockHash: frame.l1BlockHash },
    ]);

    await send({ isFinalized: false });
    expect(await rows()).toEqual(finalized);
    await send({
      isFinalized: false,
      l1BlockNumber: String(BigInt(String(frame.l1BlockNumber)) + 1n),
      l1BlockHash: REORGED_OUT_BLOCK_HASH,
    });
    expect(await rows()).toEqual(finalized);
  });
});
