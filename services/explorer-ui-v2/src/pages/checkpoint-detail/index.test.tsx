import { type ChicmozL2Checkpoint } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({
  checkpoint: undefined as unknown,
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
    useParams: () => ({ checkpointNumber: "33600" }),
  };
});
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useGetCheckpoint: () => ({ data: shown.checkpoint, ...shown.query }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { CheckpointDetailPage } = await import("./index");
const { unlistedProofNote } = await import("~/lib/checkpoint");

const hex = (byte: string, bytes = 32) => `0x${byte.repeat(bytes)}` as const;
const PROPOSAL_TX = hex("a5");
const PROOF_TX = hex("87");
const PROVER = hex("a0", 20);
const OTHER_ARCHIVE = hex("0c");

const PROPOSED_ON_L1 = {
  l1BlockNumber: 12169706n,
  l1BlockHash: hex("ed"),
  l1BlockTimestamp: 1795107396000,
  l1TransactionHash: PROPOSAL_TX,
  l1ContractAddress: hex("1f", 20),
  isFinalized: true,
};

// Recorded testnet checkpoint 33600: blocks 46972 to 46977, one slot.
const onL1: ChicmozL2Checkpoint = {
  checkpointNumber: 33600n,
  slot: 33877,
  epoch: 1058,
  status: "finalized",
  firstBlock: 46972n,
  lastBlock: 46977n,
  blockCount: 6,
  archiveRoot: hex("0b"),
  proposedOnL1: PROPOSED_ON_L1,
  blocks: [0, 1, 2, 3, 4, 5].map((index) => ({
    height: 46972n + BigInt(index),
    hash: hex(`${index}${index}`),
    indexWithinCheckpoint: index,
    txCount: 1,
    timestamp: 1795107396000,
  })),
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
  otherProposals: [],
};

// A fresh single-block checkpoint, before the rollup's epoch length is known.
const notOnL1: ChicmozL2Checkpoint = {
  ...onL1,
  epoch: null,
  status: "proposed",
  lastBlock: onL1.firstBlock,
  blockCount: 1,
  blocks: onL1.blocks.slice(0, 1),
  archiveRoot: null,
  proposedOnL1: null,
  proofs: [],
};

// The page's text, tags dropped, and every link target.
const render = (
  checkpoint: ChicmozL2Checkpoint | undefined,
  query: Record<string, unknown> = {},
) => {
  shown.checkpoint = checkpoint;
  shown.query = query;
  const html = renderToStaticMarkup(<CheckpointDetailPage />);
  return {
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    links: [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href),
    statusChip: html.includes(
      `<span class="k">Status</span><span class="v"><span class="status-pill ${checkpoint?.status}">`,
    ),
  };
};

const PROPOSAL = "Proposal tx 0xa5a5a5a5a5a5…a5a5a5a5a5a5 ";

describe("CheckpointDetailPage", () => {
  it("shows a checkpoint on L1 with its blocks, its finalized proposal and each proof", () => {
    const { text, links, statusChip } = render(onL1);

    expect(text).toContain("Epoch 1,058");
    expect(statusChip).toBe(true);
    expect(text).toContain("Blocks #46,972 – #46,977 · 6 blocks");
    // The status chip says finalized, so no finality row repeats it.
    expect(text).toContain(`${PROPOSAL}L1 block #12,169,706 L1 block hash`);
    // No lag column: a checkpoint's proofs are not measured from a close.
    expect(text).toContain("End checkpoint L1 block Age");
    expect(text).toContain(
      "0xa0a0a0a0…a0a0a0a0 0x87878787…87878787 #33,608 #12,169,799",
    );
    expect(links.filter((href) => href.startsWith("/blocks/"))).toEqual([
      "/blocks/46972",
      "/blocks/46977",
      ...onL1.blocks.map(({ height }) => `/blocks/${height}`),
    ]);
    expect(links).toContain("/checkpoints/33608");
    expect(links.filter((href) => href.startsWith("/epochs/"))).toEqual([
      "/epochs/1058",
    ]);
    expect(text).not.toContain("not on L1 yet");
    expect(text).not.toContain("Other proposals with this number");
  });

  it("shows a checkpoint not on L1 yet as a normal state, with no epoch and no proof", () => {
    const { text, links } = render(notOnL1);

    expect(text).toContain("Ethereum anchor proposal not on L1 yet");
    expect(text).toContain("Epoch not known yet");
    expect(links.some((href) => href.startsWith("/epochs/"))).toBe(false);
    expect(text).toContain("Blocks #46,972 – #46,972 · 1 block ");
    expect(text).toContain("Proofs finalized on Ethereum not proven yet");
    expect(text).not.toContain("couldn't load");
  });

  it("says that the node reports a proven checkpoint proven while it lists no proof, and shows its proposal's finality", () => {
    const { text } = render({ ...onL1, status: "proven", proofs: [] });

    expect(text).toContain(
      "Proofs finalized on Ethereum the node reports this checkpoint proven; its proof transaction is listed once Ethereum finalizes it",
    );
    expect(text).toContain(`${PROPOSAL}Finality finalized on Ethereum`);
  });

  it("says that no proof transaction is stored while a finalized checkpoint lists none", () => {
    expect(render({ ...onL1, proofs: [] }).text).toContain(
      `Proofs finalized on Ethereum ${unlistedProofNote("finalized", "checkpoint")}`,
    );
  });

  it("links no next checkpoint from the highest number the API accepts", () => {
    const { links } = render({ ...onL1, checkpointNumber: 2n ** 63n - 1n });

    expect(links.filter((href) => href.startsWith("/checkpoints/9"))).toEqual([
      "/checkpoints/9223372036854775806",
    ]);
  });

  it("shows a proposal that Ethereum has not finalized yet as such", () => {
    expect(
      render({
        ...onL1,
        status: "checkpointed",
        proposedOnL1: { ...PROPOSED_ON_L1, isFinalized: false },
      }).text,
    ).toContain("Finality not yet finalized on Ethereum");
  });

  it("shows a failed load with a retry", () => {
    expect(render(undefined, { isError: true }).text).toContain(
      "load checkpoint · retry",
    );
  });

  it("lists another proposal with this number", () => {
    const { text } = render({
      ...onL1,
      otherProposals: [
        {
          archive: OTHER_ARCHIVE,
          l1BlockNumber: 12169650n,
          l1TransactionHash: null,
        },
      ],
    });

    expect(text).toContain(
      `Other proposals with this number 1 proposals of this number whose archive matches no canonical block of this rollup version Archive Proposal tx L1 block ${OTHER_ARCHIVE} — #12,169,650`,
    );
  });
});
