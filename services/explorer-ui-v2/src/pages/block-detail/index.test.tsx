import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const BLOCK = `0x${"ab".repeat(32)}`;
const tx = (byte: string) => `0x${byte.repeat(32)}`;
const [TX_A, TX_B, TX_C] = [tx("0a"), tx("0b"), tx("0c")];
const ONE = (10n ** 18n).toString();
const TWO = (2n * 10n ** 18n).toString();
const shown = vi.hoisted(() => ({
  block: undefined as unknown,
  heightRead: undefined as unknown,
  checkpoint: undefined as unknown,
  chainInfo: undefined as unknown,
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
    useParams: () => ({ blockNumber: BLOCK }),
  };
});
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useGetBlockByIdentifier: () => ({ data: shown.block }),
  useGetTableTxEffectsByBlockHeight: () => ({ data: shown.heightRead }),
  useChainInfo: () => ({ data: shown.chainInfo }),
  // The page asks for a checkpoint only by number; undefined asks for none.
  useGetCheckpoint: (checkpointNumber: string | undefined) => ({
    data: checkpointNumber === undefined ? undefined : shown.checkpoint,
  }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { BlockDetailPage } = await import("./index");
const { formatFees } = await import("~/lib/utils");
const { PROOF_AWAITS_FINALITY } = await import("~/lib/checkpoint");

const ORPHAN = { timestamp: 1_700_000_000_000, hasOrphanedParent: false };
const blockWith = (fields: Record<string, unknown>) => ({
  hash: BLOCK,
  height: 7n,
  nativeStatus: "proposed",
  archive: { root: BLOCK },
  header: {
    lastArchive: { root: BLOCK },
    totalFees: "0",
    totalManaUsed: 0n,
    globalVariables: {
      timestamp: 1_700_000_000n,
      version: 1,
      slotNumber: 1,
      coinbase: BLOCK,
      feeRecipient: BLOCK,
      gasFees: { feePerDaGas: 0, feePerL2Gas: 0 },
    },
  },
  body: { txEffects: [] },
  ...fields,
});

// The tx rows, as [tx hash, index, fee], and whether the page notes where a
// tx mined again is listed.
const render = ({
  body,
  orphaned,
  heightRead,
}: {
  body: string[];
  orphaned: boolean;
  heightRead: Array<[txHash: string, fee: string]>;
}) => {
  shown.block = blockWith({
    orphan: orphaned ? ORPHAN : undefined,
    body: { txEffects: body.map((txHash) => ({ txHash })) },
  });
  shown.heightRead = heightRead.map(([txHash, transactionFee]) => ({
    blockNumber: 7n,
    txHash,
    transactionFee,
    timestamp: 1_700_000_000_000,
  }));
  const html = renderToStaticMarkup(<BlockDetailPage />);
  return {
    rows: [
      ...html.matchAll(
        /href="\/tx-effects\/([^"]+)">.*?<span class="idx">(.*?)<\/span><span class="num">(.*?)<span/g,
      ),
    ].map(([, txHash, index, fee]) => [txHash, index, fee]),
    note: html.includes("a later block also mined"),
  };
};

describe("BlockDetailPage", () => {
  it("lists an orphaned block's own txs with no index or fee, and notes where a tx mined again is listed", () => {
    expect(
      render({
        body: [TX_A, TX_B],
        orphaned: true,
        heightRead: [
          [TX_B, ONE],
          [TX_C, TWO],
        ],
      }),
    ).toEqual({
      rows: [
        [TX_A, "—", "—"],
        [TX_B, "—", "—"],
      ],
      note: true,
    });
  });

  it("lists a block's txs in its order, each with its index and its own fee", () => {
    expect(
      render({
        body: [TX_B, TX_C],
        orphaned: false,
        heightRead: [
          [TX_C, TWO],
          [TX_B, ONE],
        ],
      }),
    ).toEqual({
      rows: [
        [TX_B, "0", formatFees(ONE)],
        [TX_C, "1", formatFees(TWO)],
      ],
      note: false,
    });
  });
});

const PROPOSAL_TX = `0x${"a5".repeat(32)}`;
const PROPOSED_ON_L1 = {
  l1ContractAddress: `0x${"1f".repeat(20)}`,
  l1BlockNumber: 12169706n,
  l1BlockTimestamp: 1795107396000,
  l1BlockHash: `0x${"ed".repeat(32)}`,
  l1TransactionHash: PROPOSAL_TX,
  isFinalized: true,
};
// Block 2 of recorded checkpoint 33600.
const IN_CHECKPOINT = {
  height: 46973n,
  checkpointNumber: 33600n,
  indexWithinCheckpoint: 1,
  nativeStatus: "finalized",
  proposedOnL1: PROPOSED_ON_L1,
};
const listing = (hashes: string[], indexes = hashes.map((_, i) => i)) => ({
  blockCount: hashes.length,
  proposedOnL1: PROPOSED_ON_L1,
  blocks: hashes.map((hash, i) => ({
    hash,
    indexWithinCheckpoint: indexes[i],
  })),
});
const OTHER_BLOCKS = [1, 2, 3, 4, 5, 6].map((n) => tx(`e${n}`));
const BLOCK_SECOND_OF_SIX = [
  OTHER_BLOCKS[0],
  BLOCK,
  ...OTHER_BLOCKS.slice(1, 5),
];

// The markup of each settlement row the checkpoint decides.
const renderCheckpointRows = (
  fields: Record<string, unknown>,
  checkpoint?: unknown,
) => {
  shown.block = blockWith(fields);
  shown.heightRead = [];
  shown.checkpoint = checkpoint;
  const html = renderToStaticMarkup(<BlockDetailPage />);
  const row = (label: string) =>
    html.match(
      new RegExp(
        `<span class="k">${label}</span><span class="v">(.*?)</span></div>`,
      ),
    )?.[1];
  return {
    checkpoint: row("Checkpoint"),
    proposalTx: row("Proposal tx"),
    proofTx: row("Proof tx"),
  };
};

describe("BlockDetailPage checkpoint row", () => {
  it("links the checkpoint with the block's position and count once the checkpoint lists the block", () => {
    expect(
      renderCheckpointRows(IN_CHECKPOINT, listing(BLOCK_SECOND_OF_SIX)),
    ).toMatchObject({
      checkpoint:
        '<a href="/checkpoints/33600">Checkpoint 33600 · block 2 of 6</a>',
      proposalTx: `<span>0xa5a5a5a5a5a5…a5a5a5a5a5a5</span><span class="mute"> · finalized on Ethereum</span>`,
    });
  });

  it.each([
    [
      "has a gap in its indexes",
      IN_CHECKPOINT,
      listing([OTHER_BLOCKS[0], BLOCK, OTHER_BLOCKS[1]], [0, 1, 3]),
      "block 2",
    ],
    [
      "starts above index 0",
      IN_CHECKPOINT,
      listing([BLOCK, ...OTHER_BLOCKS.slice(0, 4)], [1, 2, 3, 4, 5]),
      "block 2",
    ],
    [
      "lists the block at another index than the block's response",
      { ...IN_CHECKPOINT, indexWithinCheckpoint: 5 },
      listing([OTHER_BLOCKS[0], BLOCK]),
      "block 6",
    ],
    [
      "has no L1 proposal yet",
      IN_CHECKPOINT,
      { ...listing(BLOCK_SECOND_OF_SIX), proposedOnL1: null },
      "block 2",
    ],
  ])(
    "omits the count of a checkpoint that %s",
    (_, block, checkpoint, position) => {
      expect(renderCheckpointRows(block, checkpoint).checkpoint).toBe(
        `<a href="/checkpoints/33600">Checkpoint 33600 · ${position}</a>`,
      );
    },
  );

  it("links the checkpoint with the block's position alone until the checkpoint arrives", () => {
    expect(renderCheckpointRows(IN_CHECKPOINT).checkpoint).toBe(
      '<a href="/checkpoints/33600">Checkpoint 33600 · block 2</a>',
    );
  });

  it("shows a block above the matched block in its checkpoint, with no count and no L1 data", () => {
    expect(
      renderCheckpointRows(
        {
          ...IN_CHECKPOINT,
          height: 46978n,
          indexWithinCheckpoint: 6,
          nativeStatus: "checkpointed",
          proposedOnL1: undefined,
        },
        listing(OTHER_BLOCKS),
      ),
    ).toEqual({
      checkpoint: '<a href="/checkpoints/33600">Checkpoint 33600 · block 7</a>',
      proposalTx: "<span>—</span>",
      proofTx: "<span>—</span>",
    });
  });

  it("shows a block without a checkpoint as not known, and claims no proof is coming", () => {
    expect(
      renderCheckpointRows({
        checkpointNumber: null,
        indexWithinCheckpoint: null,
        nativeStatus: "proven",
      }),
    ).toEqual({
      checkpoint: '<span class="mute">not known</span>',
      proposalTx: "<span>—</span>",
      proofTx: "<span>—</span>",
    });
  });

  it("shows an orphaned block's checkpoint number as plain text", () => {
    expect(
      renderCheckpointRows(
        { ...IN_CHECKPOINT, orphan: ORPHAN, proposedOnL1: undefined },
        listing([BLOCK]),
      ).checkpoint,
    ).toBe("Checkpoint 33600 · block 2");
  });

  it("shows the checkpoint number of a block of an older rollup as plain text, with no count", () => {
    shown.chainInfo = { rollupVersion: 2n };
    onTestFinished(() => {
      shown.chainInfo = undefined;
    });
    expect(
      renderCheckpointRows(IN_CHECKPOINT, listing(BLOCK_SECOND_OF_SIX))
        .checkpoint,
    ).toBe("Checkpoint 33600 · block 2");
  });

  it("says that the proof transaction appears once Ethereum finalizes it while a proven block shows no proof", () => {
    expect(
      renderCheckpointRows({ ...IN_CHECKPOINT, nativeStatus: "proven" })
        .proofTx,
    ).toBe(`<span class="mute">${PROOF_AWAITS_FINALITY}</span>`);
  });

  it("says that no finalized proof transaction is available while a finalized block shows no proof", () => {
    expect(renderCheckpointRows(IN_CHECKPOINT).proofTx).toBe(
      '<span class="mute">no finalized proof transaction available</span>',
    );
  });
});
