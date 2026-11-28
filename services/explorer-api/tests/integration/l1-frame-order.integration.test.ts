import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { deliver } from "@chicmoz/test-harness";
import { type SQL, sql } from "drizzle-orm";
import { type PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { producerFrameData } from "./support/recorded-blocks.js";

type Message = Record<string, unknown>;
type Frame = { l1Block: number; tx: string; isFinalized: boolean };
type Kind = "proposal" | "proof";

const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
// The committed producer frame, under the new key only.
const recorded = (name: string, eventType: string): Message =>
  Object.fromEntries(
    Object.entries(
      producerFrameData(name, eventType, "ethereum-listener") as Message,
    ).filter(([key]) => key !== "l2BlockNumber"),
  );
// As the stored row reads back through `execute`.
const row = ({ l1Block, tx: hash, isFinalized }: Frame) => ({
  l1_block_number: String(l1Block),
  l1_transaction_hash: hash,
  is_finalized: isFinalized,
});

// The L1 listener sends every log as the live watcher sees it, then again from
// the finalized pass, and replays either after a restart; the order of the
// deliveries must not decide the stored row.
describe("L1 proposal and proof rows under any order of delivery", () => {
  let api: ExplorerApiForTest;
  let kinds: Record<
    Kind,
    { handler: EventHandler; base: Message; table: PgTable }
  >;
  let getChainRevision: () => Promise<string>;
  let execute: (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>;
  let nextCheckpoint = 1;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const handlers = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    );
    const schema = await import("../../src/svcs/database/schema/index.js");
    ({ getChainRevision } = await import(
      "../../src/svcs/cache/chain-revision.js"
    ));
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    execute = (query) => getDb().execute(query);
    kinds = {
      proposal: {
        handler: handlers.l1L2BlockProposedHandler,
        base: recorded(
          "checkpoint-proposed-33600",
          "L1_L2_BLOCK_PROPOSED_EVENT",
        ),
        table: schema.l1L2BlockProposedTable,
      },
      proof: {
        handler: handlers.l1L2ProofVerifiedHandler,
        base: recorded("proof-verified-33608", "L1_L2_PROOF_VERIFIED_EVENT"),
        table: schema.l1L2ProofVerifiedTable,
      },
    };
  });

  afterAll(async () => {
    await api?.close();
  });

  /** A key no other case uses: its deliveries and its one stored row. */
  const keyOf = (kind: Kind) => {
    const { handler, base, table } = kinds[kind];
    const checkpointNumber = nextCheckpoint++;
    const where = sql`l2_block_number = ${checkpointNumber}`;
    return {
      send: ({ l1Block, tx: hash, isFinalized }: Frame) =>
        deliver(handler, {
          ...base,
          checkpointNumber: String(checkpointNumber),
          l1BlockNumber: String(l1Block),
          l1TransactionHash: hash,
          isFinalized,
        } as unknown as ChicmozMessageBusPayload),
      stored: async () => {
        const { rows } = await execute(
          sql`SELECT l1_block_number::text, l1_transaction_hash, is_finalized FROM ${table} WHERE ${where}`,
        );
        expect(rows).toHaveLength(1);
        return rows[0];
      },
      storeNullFinality: () =>
        execute(sql`UPDATE ${table} SET is_finalized = NULL WHERE ${where}`),
    };
  };

  const KINDS: Kind[] = ["proposal", "proof"];

  it.each(KINDS)(
    "%s: a live frame with another transaction leaves a finalized row as it is",
    async (kind) => {
      const key = keyOf(kind);
      const finalized = { l1Block: 100, tx: tx(1), isFinalized: true };
      await key.send(finalized);
      await key.send({ l1Block: 105, tx: tx(2), isFinalized: false });
      expect(await key.stored()).toEqual(row(finalized));
    },
  );

  it.each(KINDS)(
    "%s: a finalized frame replaces a live row, also from a lower L1 block",
    async (kind) => {
      const key = keyOf(kind);
      await key.send({ l1Block: 105, tx: tx(2), isFinalized: false });
      const finalized = { l1Block: 100, tx: tx(1), isFinalized: true };
      await key.send(finalized);
      expect(await key.stored()).toEqual(row(finalized));
    },
  );

  it.each(KINDS)("%s: a stored is_finalized NULL counts as live", async (kind) => {
    const key = keyOf(kind);
    await key.send({ l1Block: 100, tx: tx(1), isFinalized: false });
    await key.storeNullFinality();
    const live = { l1Block: 101, tx: tx(2), isFinalized: false };
    await key.send(live);
    expect(await key.stored()).toEqual(row(live));
    await key.storeNullFinality();
    const finalized = { l1Block: 90, tx: tx(3), isFinalized: true };
    await key.send(finalized);
    expect(await key.stored()).toEqual(row(finalized));
  });

  it.each(KINDS)(
    "%s: an older live frame delivered after a newer one changes nothing",
    async (kind) => {
      const key = keyOf(kind);
      const newer = { l1Block: 110, tx: tx(2), isFinalized: false };
      await key.send(newer);
      await key.send({ l1Block: 100, tx: tx(1), isFinalized: false });
      expect(await key.stored()).toEqual(row(newer));
    },
  );

  it("proposal: an older finalized frame delivered after a newer one changes nothing", async () => {
    const key = keyOf("proposal");
    const newer = { l1Block: 110, tx: tx(2), isFinalized: true };
    await key.send(newer);
    await key.send({ l1Block: 100, tx: tx(1), isFinalized: true });
    expect(await key.stored()).toEqual(row(newer));
  });

  it("proof: the earliest finalized frame is kept whatever the order of delivery", async () => {
    const earliest = { l1Block: 100, tx: tx(1), isFinalized: true };
    const later = { l1Block: 110, tx: tx(2), isFinalized: true };
    for (const order of [
      [earliest, later],
      [later, earliest],
    ]) {
      const key = keyOf("proof");
      for (const frame of order) {
        await key.send(frame);
      }
      expect(await key.stored()).toEqual(row(earliest));
    }
  });

  it.each(KINDS)(
    "%s: a delivery that changes no row still bumps the chain revision",
    async (kind) => {
      const key = keyOf(kind);
      const finalized = { l1Block: 100, tx: tx(1), isFinalized: true };
      await key.send(finalized);
      const before = await getChainRevision();
      await key.send(finalized);
      expect(await key.stored()).toEqual(row(finalized));
      expect(await getChainRevision()).not.toBe(before);
    },
  );
});
