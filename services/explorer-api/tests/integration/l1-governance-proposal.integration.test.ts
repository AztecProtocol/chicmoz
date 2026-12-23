import { deliver } from "@chicmoz/test-harness";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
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
// Every field the producer reads from contracts rather than from the log.
const CONTRACT_READS = new Set([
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
  "uri",
]);
// Constructed: the finalized copy without its transaction hash and with every
// contract read missing; the schema requires the URI, as null.
const FINALIZED_WITHOUT_READS_OR_HASH: Copy = {
  ...omit(PROPOSED, CONTRACT_READS),
  uri: null,
  l1TransactionHash: null,
};
const inBlock = (offset: bigint, hashByte: string): Copy => ({
  isFinalized: false,
  l1BlockNumber: String(BigInt(String(PROPOSED.l1BlockNumber)) + offset),
  l1BlockHash: `0x${hashByte.repeat(32)}`,
  l1BlockTimestamp: Number(PROPOSED.l1BlockTimestamp) + Number(offset) * 12_000,
});
// Constructed: live copies from reorged-out blocks below and above the
// finalized one: the lower of the same transaction, read before any vote; the
// higher of another transaction and payload, unlike the insert defaults.
const LOWER_REORGED_LIVE: Copy = {
  ...PROPOSED,
  ...inBlock(-1n, "ab"),
  state: "Pending",
  summedYea: "0",
};
const HIGHER_REORGED_LIVE: Copy = {
  ...PROPOSED,
  ...inBlock(1n, "cd"),
  proposalAddress: `0x${"22".repeat(20)}`,
  l1TransactionHash: `0x${"34".repeat(32)}`,
  cachedState: "Active",
  summedNay: "3",
};
// Constructed: a live copy of the finalized log published after votes, its
// snapshot power read failing.
const NEWER_SNAPSHOT = {
  state: "Queued",
  cachedState: "Active",
  summedYea: "700000000000000000000000000",
  summedNay: "1",
};
const NEWER_SNAPSHOT_LIVE: Copy = {
  ...PROPOSED,
  ...NEWER_SNAPSHOT,
  snapshotTotalPower: null,
  votesNeeded: null,
  isFinalized: false,
};
// Constructed: live copies of other logs at the finalized log's height, one
// from another block and one from another transaction.
const OTHER_TALLIES = {
  summedYea: "800000000000000000000000000",
  summedNay: "2",
};
const OTHER_LOGS_AT_ITS_HEIGHT: Copy[] = [
  {
    ...PROPOSED,
    ...OTHER_TALLIES,
    isFinalized: false,
    l1BlockHash: `0x${"ef".repeat(32)}`,
  },
  {
    ...PROPOSED,
    ...OTHER_TALLIES,
    isFinalized: false,
    l1TransactionHash: `0x${"12".repeat(32)}`,
  },
];

describe("the governance proposal row across copies of its Proposed log", () => {
  let api: ExplorerApiForTest;
  let send: (copy: Copy) => Promise<void>;
  let row: () => Promise<Copy>;
  let clear: () => Promise<void>;
  let alone: (copy: Copy) => Promise<Copy>;
  let sendUri: (reply: Copy) => Promise<void>;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { governanceProposedHandler, governanceUriResolvedHandler } =
      await import("../../src/events/received/on-governance-events.js");
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1GovernanceProposalsTable } = await import(
      "../../src/svcs/database/schema/l1/governance.js"
    );
    send = async (copy) =>
      deliver(governanceProposedHandler, copy as ChicmozMessageBusPayload);
    sendUri = async (reply) =>
      deliver(governanceUriResolvedHandler, reply as ChicmozMessageBusPayload);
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
  // and a replacing copy keeping any of the replaced row's values.
  it("is the finalized copy once delivered, else the live copy from the highest L1 block, each as stored alone", async () => {
    const finalizedAlone = await alone(FINALIZED_WITHOUT_READS_OR_HASH);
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
      FINALIZED_WITHOUT_READS_OR_HASH,
      HIGHER_REORGED_LIVE,
      LOWER_REORGED_LIVE,
    ]) {
      await send(copy);
      expect(await row()).toEqual(finalizedAlone);
    }
  });

  // Catches a copy without a transaction hash rejected, counted as another log
  // or blanking the hash; a later copy's values not filling the row, or its
  // missing ones clearing it; finality not taken from a finalized copy or lost
  // to a live one; and a copy at its height from another block or transaction
  // counted as its log.
  it("merges the copies of its own log and ignores live copies of other logs at its height", async () => {
    const finalizedAlone = await alone(PROPOSED);

    await send({ ...FINALIZED_WITHOUT_READS_OR_HASH, isFinalized: false });
    const liveWithoutReads = await row();
    await send(FINALIZED_WITHOUT_READS_OR_HASH);
    expect(await row()).toEqual({ ...liveWithoutReads, isFinalized: true });
    await send({ ...PROPOSED, isFinalized: false });
    expect(await row()).toEqual(finalizedAlone);
    await send(NEWER_SNAPSHOT_LIVE);
    const newer = { ...finalizedAlone, ...NEWER_SNAPSHOT };
    expect(await row()).toEqual(newer);
    for (const copy of [
      ...OTHER_LOGS_AT_ITS_HEIGHT,
      FINALIZED_WITHOUT_READS_OR_HASH,
    ]) {
      await send(copy);
      expect(await row()).toEqual(newer);
    }
  });

  describe("and the metadata its URI leads to", () => {
    const pullRequest = (number: number) =>
      `https://github.com/AztecProtocol/governance/pull/${number}`;
    const github = vi.fn<typeof fetch>();
    const titled = (title: string) => () =>
      Promise.resolve(
        new Response(JSON.stringify({ title, body: null, merged: false })),
      );
    const unavailable = () =>
      Promise.resolve(new Response("{}", { status: 503 }));
    const title = async () =>
      ((await row()).metadata as { title: string } | null)?.title ?? null;

    beforeEach(() => {
      vi.stubGlobal("fetch", github);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      github.mockReset();
    });

    it("stores a proposal before it asks for them, asks again at its next copy, and keeps what it has under the same URI", async () => {
      const pending = { ...PROPOSED, uri: pullRequest(1), isFinalized: false };
      const finalized = { ...pending, isFinalized: true };

      // Read while GitHub is asked, compared later: the lookup takes what
      // this throws for a failed request.
      let duringLookup: Copy | undefined;
      github.mockImplementationOnce(async () => {
        duringLookup = await row();
        return unavailable();
      });
      await send(pending);
      expect(duringLookup).toMatchObject({ uri: pullRequest(1) });
      expect((await row()).metadata).toBeNull();

      github.mockImplementationOnce(titled("First"));
      await send(finalized);
      expect(await title()).toBe("First");

      await send(finalized);
      await send({ ...finalized, uri: null });
      expect(github).toHaveBeenCalledTimes(2);
      expect(await title()).toBe("First");

      github.mockImplementationOnce(unavailable);
      await send({ ...finalized, uri: pullRequest(2) });
      expect((await row()).metadata).toBeNull();
    });

    it("does not store what it found for a URI the row no longer has", async () => {
      github
        .mockImplementationOnce(async () => {
          await send({ ...PROPOSED, uri: pullRequest(2) });
          return titled("First")();
        })
        .mockImplementationOnce(unavailable);

      await send({ ...PROPOSED, uri: pullRequest(1) });

      expect(github).toHaveBeenCalledTimes(2);
      expect(await row()).toMatchObject({
        uri: pullRequest(2),
        metadata: null,
      });
    });

    it("stores a proposal whose URI Postgres cannot hold, without the URI", async () => {
      await send({ ...PROPOSED, uri: "ipfs://a\0b" });

      expect(await row()).toMatchObject({ uri: null, metadata: null });
      expect(github).not.toHaveBeenCalled();
    });

    it("takes a looked-up URI only for the payload it was read from and only when it has none, and asks again at a redelivery", async () => {
      const reply = {
        proposalId: String(PROPOSED.proposalId),
        proposalAddress: PROPOSED.proposalAddress,
        uri: pullRequest(1),
        resolvedAt: 0,
      };
      await send({ ...PROPOSED, uri: null });

      await sendUri({ ...reply, proposalAddress: `0x${"22".repeat(20)}` });
      expect(await row()).toMatchObject({ uri: null });

      github.mockImplementationOnce(unavailable);
      await sendUri(reply);
      expect(await row()).toMatchObject({
        uri: pullRequest(1),
        metadata: null,
      });

      github.mockImplementationOnce(titled("First"));
      await sendUri(reply);
      expect(await title()).toBe("First");

      await sendUri({ ...reply, uri: pullRequest(2) });
      expect(await row()).toMatchObject({ uri: pullRequest(1) });
      expect(await title()).toBe("First");
      expect(github).toHaveBeenCalledTimes(2);
    });
  });
});
