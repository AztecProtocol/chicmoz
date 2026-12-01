import { deliver } from "@chicmoz/test-harness";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { producerFrameData } from "./support/recorded-blocks.js";

type Copy = Record<string, unknown>;

const omit = (record: Copy, keys: ReadonlySet<string>): Copy =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)));

const PROPOSED = producerFrameData(
  "governance-proposed",
  "L1_GOVERNANCE_PROPOSED_EVENT",
  "ethereum-listener",
) as Copy;
// Constructed: the live copy of the log from a block that was reorged out,
// read before any vote.
const REORGED_OUT_LIVE: Copy = {
  ...PROPOSED,
  isFinalized: false,
  l1BlockNumber: String(BigInt(String(PROPOSED.l1BlockNumber)) - 1n),
  l1BlockHash: `0x${"ab".repeat(32)}`,
  l1BlockTimestamp: Number(PROPOSED.l1BlockTimestamp) - 12_000,
  state: "Pending",
  summedYea: "0",
};
// Every field the producer reads from contracts rather than from the log.
const SNAPSHOT_FIELDS = new Set([
  "originalPayloadAddress",
  "proposer",
  "governanceProposerAddress",
  "state",
  "cachedState",
  "pendingThrough",
  "activeThrough",
  "queuedThrough",
  "executableThrough",
  "summedYea",
  "summedNay",
  "snapshotTotalPower",
  "votesNeeded",
  "configuration",
]);

describe("the governance proposal row across copies of its Proposed log", () => {
  let api: ExplorerApiForTest;
  let send: (copy: Copy) => Promise<void>;
  let row: () => Promise<Copy>;
  let clear: () => Promise<void>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { governanceProposedHandler } = await import(
      "../../src/events/received/on-governance-events.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1GovernanceProposalsTable } = await import(
      "../../src/svcs/database/schema/l1/governance.js"
    );
    send = async (copy) =>
      deliver(governanceProposedHandler, copy as ChicmozMessageBusPayload);
    row = async () => {
      const rows = await getDb().select().from(l1GovernanceProposalsTable);
      expect(rows).toHaveLength(1);
      return omit(rows[0], new Set(["id"]));
    };
    clear = async () => {
      await getDb().delete(l1GovernanceProposalsTable);
    };
  });

  beforeEach(async () => {
    await clear();
  });

  afterAll(async () => {
    await api?.close();
  });

  // Catches a live copy after the finalized one replacing its finality, block
  // fields or snapshot, and an earlier live copy's createdAt surviving it.
  it("is what the finalized copy alone writes, whatever live copies surround it", async () => {
    await send(PROPOSED);
    const finalizedAlone = await row();
    await clear();

    await send(REORGED_OUT_LIVE);
    expect(await row()).toMatchObject({ isFinalized: false, state: "Pending" });
    await send(PROPOSED);
    expect(await row()).toEqual(finalizedAlone);
    const after = [
      PROPOSED,
      { ...PROPOSED, isFinalized: false },
      REORGED_OUT_LIVE,
    ];
    for (const copy of after) {
      await send(copy);
      expect(await row()).toEqual(finalizedAlone);
    }
  });

  // Catches the live copy from a lower L1 block replacing the one from a higher
  // block, or being kept over it, depending on which is delivered last.
  it("keeps the live copy from the higher L1 block in either order", async () => {
    const live = { ...PROPOSED, isFinalized: false };
    await send(live);
    const liveAlone = await row();
    await clear();

    await send(REORGED_OUT_LIVE);
    await send(live);
    expect(await row()).toEqual(liveAlone);
    await send(REORGED_OUT_LIVE);
    expect(await row()).toEqual(liveAlone);
  });

  // Catches a copy without the snapshot resetting state to Pending, the totals
  // to 0 and the other snapshot fields to null.
  it("keeps the stored snapshot when a copy carries none, and takes a newer one", async () => {
    await send({ ...PROPOSED, isFinalized: false });
    const live = await row();

    await send(omit(PROPOSED, SNAPSHOT_FIELDS));
    expect(await row()).toEqual({ ...live, isFinalized: true });

    await send({ ...PROPOSED, state: "Queued", summedNay: "1" });
    expect(await row()).toEqual({
      ...live,
      isFinalized: true,
      state: "Queued",
      summedNay: "1",
    });
  });
});
