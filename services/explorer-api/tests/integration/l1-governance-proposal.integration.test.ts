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
const inBlock = (offset: bigint, hashByte: string): Copy => ({
  isFinalized: false,
  l1BlockNumber: String(BigInt(String(PROPOSED.l1BlockNumber)) + offset),
  l1BlockHash: `0x${hashByte.repeat(32)}`,
  l1BlockTimestamp: Number(PROPOSED.l1BlockTimestamp) + Number(offset) * 12_000,
});
// Constructed: live copies of the transaction's log from reorged-out blocks
// below and above the finalized one; the lower one read before any vote.
const LOWER_REORGED_LIVE: Copy = {
  ...PROPOSED,
  ...inBlock(-1n, "ab"),
  state: "Pending",
  summedYea: "0",
};
const HIGHER_REORGED_LIVE: Copy = { ...PROPOSED, ...inBlock(1n, "cd") };
// Constructed: the finalized copy read before the snapshot power could be,
// and without a URI.
const FINALIZED_WITHOUT_POWER_OR_URI: Copy = {
  ...PROPOSED,
  snapshotTotalPower: null,
  votesNeeded: null,
  uri: null,
};
// Constructed: a live copy of the finalized log published after votes.
const NEWER_SNAPSHOT = {
  state: "Queued",
  cachedState: "Active",
  summedYea: "700000000000000000000000000",
  summedNay: "1",
};
const NEWER_SNAPSHOT_LIVE: Copy = {
  ...PROPOSED,
  ...NEWER_SNAPSHOT,
  isFinalized: false,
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
  let alone: (copy: Copy) => Promise<Copy>;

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
    alone = async (copy) => {
      await clear();
      await send(copy);
      const stored = await row();
      await clear();
      return stored;
    };
  });

  beforeEach(async () => {
    await clear();
  });

  afterAll(async () => {
    await api?.close();
  });

  // Catches a live copy of another log replacing the finalized copy, also one
  // from a higher L1 block; a lower block's live copy replacing a higher one's;
  // and a replacing copy keeping the replaced row's power, URI or metadata.
  it("is the finalized copy once delivered, else the live copy from the highest L1 block, each as stored alone", async () => {
    const finalizedAlone = await alone(FINALIZED_WITHOUT_POWER_OR_URI);
    const higherAlone = await alone(HIGHER_REORGED_LIVE);

    for (const copy of [
      LOWER_REORGED_LIVE,
      HIGHER_REORGED_LIVE,
      LOWER_REORGED_LIVE,
    ]) {
      await send(copy);
    }
    expect(await row()).toEqual(higherAlone);
    for (const copy of [
      FINALIZED_WITHOUT_POWER_OR_URI,
      HIGHER_REORGED_LIVE,
      LOWER_REORGED_LIVE,
      FINALIZED_WITHOUT_POWER_OR_URI,
    ]) {
      await send(copy);
      expect(await row()).toEqual(finalizedAlone);
    }
  });

  // Catches a live copy of the finalized log un-finalizing the row or being
  // dropped with its newer snapshot, and a copy without the snapshot or URI
  // resetting state and tallies to their defaults, clearing the other snapshot
  // fields or the URI, or replacing the metadata alone.
  it("keeps its log's finality and the last copy's snapshot, and what a copy lacks", async () => {
    await send(PROPOSED);
    const finalized = await row();

    await send(NEWER_SNAPSHOT_LIVE);
    const newer = { ...finalized, ...NEWER_SNAPSHOT };
    expect(await row()).toEqual(newer);
    await send({
      ...omit(PROPOSED, SNAPSHOT_FIELDS),
      isFinalized: false,
      uri: null,
    });
    expect(await row()).toEqual(newer);
  });
});
