import {
  type ChicmozL2CheckpointSummary,
  type ChicmozL2Epoch,
} from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({
  epoch: undefined as unknown,
  query: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      to,
      params,
      children,
    }: {
      to: string;
      params?: Record<string, string>;
      children: ReactNode;
    }) =>
      createElement(
        "a",
        {
          href: to.replace(
            /\$(\w+)/g,
            (_, name: string) => params?.[name] ?? "",
          ),
        },
        children,
      ),
    useParams: () => ({ epochNumber: "1058" }),
  };
});
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useGetEpoch: () => ({ data: shown.epoch, ...shown.query }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { EpochDetailPage } = await import("./index");

const hex = (byte: string, bytes = 32) => `0x${byte.repeat(bytes)}` as const;
const PROOF_TX = hex("87");
const PROVER = hex("a0", 20);

const checkpoint = (
  checkpointNumber: bigint,
  firstBlock: bigint,
  blockCount: number,
  slot: number,
): ChicmozL2CheckpointSummary => ({
  checkpointNumber,
  slot,
  epoch: 1058,
  status: "finalized",
  firstBlock,
  lastBlock: firstBlock + BigInt(blockCount - 1),
  blockCount,
  archiveRoot: hex("0b"),
  proposedOnL1: {
    l1BlockNumber: 12169706n + checkpointNumber - 33600n,
    l1BlockHash: hex("ed"),
    l1BlockTimestamp: 1795107396000,
    l1TransactionHash: hex("a5"),
    l1ContractAddress: hex("1f", 20),
    isFinalized: true,
  },
});

// Testnet epoch 1058 of 32 slots, from recorded checkpoint 33600 (blocks
// 46972 to 46977) and a next checkpoint of two blocks.
const epoch: ChicmozL2Epoch = {
  epochNumber: 1058,
  epochDuration: 32,
  firstSlot: 33856,
  lastSlot: 33887,
  ended: false,
  status: "finalized",
  firstCheckpoint: 33600n,
  lastCheckpoint: 33601n,
  checkpointCount: 2,
  firstBlock: 46972n,
  lastBlock: 46979n,
  blockCount: 8,
  txCount: 7,
  firstBlockTimestamp: 1795107396000,
  lastBlockTimestamp: 1795107468000,
  proofs: [
    {
      proverId: PROVER,
      lastCheckpointNumber: 33608n,
      l1BlockNumber: 12169799n,
      l1BlockHash: hex("59"),
      l1BlockTimestamp: 1795108524000,
      l1TransactionHash: PROOF_TX,
      isFinalized: true,
    },
  ],
  checkpoints: [
    checkpoint(33600n, 46972n, 6, 33877),
    checkpoint(33601n, 46978n, 2, 33878),
  ],
};

// The page's text, tags dropped, and every link target.
const render = (
  shownEpoch: ChicmozL2Epoch | null | undefined,
  query: Record<string, unknown> = {},
) => {
  shown.epoch = shownEpoch;
  shown.query = query;
  const html = renderToStaticMarkup(<EpochDetailPage />);
  return {
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    links: [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href),
    statusChip: html.includes(
      `<span class="k">Status</span><span class="v"><span class="status-pill ${shownEpoch?.status}">`,
    ),
  };
};

const epochLinks = (links: string[]) =>
  links.filter((href) => href.startsWith("/epochs/"));

describe("EpochDetailPage", () => {
  it("shows an epoch with its slots, its checkpoints and blocks, each finalized proof and the previous epoch", () => {
    const { text, links, statusChip } = render(epoch);

    expect(text).toContain(
      "Slots 33,856 – 33,887 · 32 slots · in progress Status finalized",
    );
    expect(statusChip).toBe(true);
    expect(text).toContain(
      "Checkpoints #33,600 – #33,601 · 2 checkpoints Blocks #46,972 – #46,979 · 8 blocks Transactions 7",
    );
    expect(text).toContain(
      "0xa0a0a0a0…a0a0a0a0 0x87878787…87878787 #33,608 #12,169,799",
    );
    expect(text).toContain(
      "# 33,600 #46,972 – #46,977 6 33,877 finalized #12,169,706 # 33,601 #46,978 – #46,979 2 33,878 finalized #12,169,707",
    );
    expect(links).toEqual(
      expect.arrayContaining(["/blocks/46972", "/blocks/46979"]),
    );
    expect(
      links.filter((href) => href.startsWith("/checkpoints/")).sort(),
    ).toEqual([
      "/checkpoints/33600",
      "/checkpoints/33600",
      "/checkpoints/33601",
      "/checkpoints/33601",
      "/checkpoints/33608",
    ]);
    // In progress: no block is in a later slot, so no next epoch exists yet.
    expect(epochLinks(links)).toEqual(["/epochs/1057"]);
  });

  describe("with the close the API gives", () => {
    // 132 s before the listed proof's L1 block, in 72 s slots.
    const CLOSE = { slotDuration: 72, endTimestamp: 1795108392000 };

    it("shows when an ended epoch closed, how long after it the first proof reached its last checkpoint, and each proof's lag", () => {
      const { text } = render({
        ...epoch,
        ...CLOSE,
        ended: true,
        fullProofTimestamp: 1795108524000,
      });

      expect(text).toContain("Closed 2026-11-19 17:13:12 UTC ·");
      expect(text).toContain(
        "First proof to reach the last checkpoint 2m 12s after close · 1 slot · 1 listed · last one 2m 12s after close",
      );
      expect(text).toContain(
        "L1 block Lag Age 0xa0a0a0a0…a0a0a0a0 0x87878787…87878787 #33,608 #12,169,799 2m 12s after close · 1 slot",
      );
    });

    describe("by the clock", () => {
      const LATER_CLOSE = { slotDuration: 72, endTimestamp: 1795108600000 };
      afterEach(() => {
        vi.useRealTimers();
      });

      it("says when an epoch closes while its close is ahead, and a proof before it as such, with no full proof yet", () => {
        vi.useFakeTimers({ toFake: ["Date"], now: 1795108599000 });
        const { text } = render({ ...epoch, ...LATER_CLOSE });

        expect(text).toContain("· 32 slots · in progress Status");
        expect(text).toContain(
          "Closes 2026-11-19 17:16:40 UTC First proof to reach the last checkpoint — · 1 listed Proofs",
        );
        expect(text).toContain("#12,169,799 1m 16s before close · 1 slot");
      });

      it("says it ended and closed once its close has passed, though no block of a later slot is stored yet", () => {
        vi.useFakeTimers({ toFake: ["Date"], now: 1795108900000 });
        const { text } = render({ ...epoch, ...LATER_CLOSE });

        expect(text).toContain("· 32 slots · ended Status");
        expect(text).toContain("Closed 2026-11-19 17:16:40 UTC · 5m 0s ago");
        expect(text).not.toContain("in progress");
      });
    });

    it("counts listed proofs up to the API's cap, and gives no last one's lag past it: the API lists the earliest", () => {
      const proofs = Array.from({ length: 256 }, (_, i) => ({
        ...epoch.proofs[0],
        proverId: `0x${i.toString(16).padStart(40, "0")}`,
      }));
      const { text } = render({ ...epoch, ...CLOSE, proofs });
      expect(text).toContain("— · 256+ listed Proofs");
      expect(text).not.toContain("last one");
    });
  });

  it("shows no close, first proof or lag while the API gives no close", () => {
    const { text } = render({
      ...epoch,
      ended: true,
      fullProofTimestamp: 1795108524000,
    });

    expect(text).not.toMatch(/Closed|Closes|First proof|Lag|close/);
  });

  it("says an epoch has ended once a later slot has a block, and links the next epoch", () => {
    const { text, links } = render({ ...epoch, ended: true });

    expect(text).toContain("· 32 slots · ended");
    expect(epochLinks(links)).toEqual(["/epochs/1057", "/epochs/1059"]);
  });

  it.each([
    [
      "proven",
      "the node reports this epoch proven; its proof transaction is listed once Ethereum finalizes it",
    ],
    [
      "finalized",
      "finalized, but no proof transaction is stored for this epoch",
    ],
    ["checkpointed", "not proven yet"],
  ] as const)("says why a %s epoch lists no proof", (status, note) => {
    expect(render({ ...epoch, status, proofs: [] }).text).toContain(
      `Proofs finalized on Ethereum ${note}`,
    );
  });

  it("links no previous epoch from epoch 0", () => {
    expect(
      epochLinks(render({ ...epoch, epochNumber: 0, ended: true }).links),
    ).toEqual(["/epochs/1"]);
  });

  it.each([
    ["loading", undefined, { isLoading: true }, "loading epoch…"],
    ["failed", undefined, { isError: true }, "load epoch · retry"],
    [
      "without a stored checkpoint",
      null,
      {},
      "no checkpoint of this epoch is stored",
    ],
  ] as const)("shows an epoch %s as such", (_state, data, query, message) => {
    expect(render(data, query).text).toContain(message);
  });

  it("says so in place of the checkpoint rows when the epoch lists none", () => {
    const { text } = render({ ...epoch, checkpoints: [] });

    expect(text).toContain(
      "Checkpoints 0 no checkpoint of this epoch is stored",
    );
    expect(text).not.toContain("Blocks Count Slot");
  });
});
