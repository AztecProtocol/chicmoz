import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

const BLOCK = `0x${"ab".repeat(32)}`;
const tx = (byte: string) => `0x${byte.repeat(32)}`;
const [TX_A, TX_B, TX_C] = [tx("0a"), tx("0b"), tx("0c")];
const ONE = (10n ** 18n).toString();
const TWO = (2n * 10n ** 18n).toString();
const shown = vi.hoisted(() => ({
  block: undefined as unknown,
  // Replaces the whole block query, for its loading and error states.
  blockQuery: undefined as unknown,
  param: undefined as string | undefined,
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
      hash,
      children,
      title,
      "aria-label": ariaLabel,
    }: {
      to: string;
      params?: Record<string, string>;
      hash?: string;
      children: ReactNode;
      title?: string;
      "aria-label"?: string;
    }) =>
      createElement(
        "a",
        {
          href:
            to.replace(/\$(\w+)/g, (_, name: string) => params?.[name] ?? "") +
            (hash ? `#${hash}` : ""),
          title,
          "aria-label": ariaLabel,
        },
        children,
      ),
    useParams: () => ({ blockNumber: shown.param ?? BLOCK }),
  };
});
vi.mock("~/components/layout", async () => {
  const { createElement } = await import("react");
  return {
    Shell: ({ children }: { children: ReactNode }) => children,
    ConsoleHead: ({ crumbs }: { crumbs: { label: string }[] }) =>
      createElement("nav", null, crumbs.map((c) => c.label).join(" › ")),
  };
});
vi.mock("~/hooks/api", () => ({
  useGetBlockByIdentifier: () => shown.blockQuery ?? { data: shown.block },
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
const { unlistedProofNote } = await import("~/lib/checkpoint");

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

// The tx rows, as [tx hash, index, fee, the fee's unit that only assistive
// technology reads], and whether the page notes where a tx mined again is
// listed.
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
        /href="\/tx-effects\/([^"]+)">.*?<span class="idx">(.*?)<\/span><span class="num">([^<]*)(?:<span class="sr-only hidden-unit" data-unit="([^"]*)"><\/span>)?<\/span>/g,
      ),
    ].map(([, txHash, index, fee, unit]) => [txHash, index, fee, unit]),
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
        [TX_A, "—", "—", undefined],
        [TX_B, "—", "—", undefined],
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
        [TX_B, "0", formatFees(ONE), "AZTEC"],
        [TX_C, "1", formatFees(TWO), "AZTEC"],
      ],
      note: false,
    });
  });

  it("nests no link inside a tx row, though the page links the fee token elsewhere", async () => {
    // Only a network with an L1 explorer makes the token a link.
    vi.resetModules();
    vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
    onTestFinished(() => {
      vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
      shown.chainInfo = undefined;
    });
    const { BlockDetailPage: OnSepolia } = await import("./index");
    shown.chainInfo = {
      l1ContractAddresses: { feeJuiceAddress: `0x${"fe".repeat(20)}` },
    };
    shown.block = blockWith({ body: { txEffects: [{ txHash: TX_A }] } });
    shown.heightRead = [];
    const html = renderToStaticMarkup(<OnSepolia />);

    expect(html).toContain("https://sepolia.etherscan.io/token/");
    expect(
      html.match(/<a href="\/tx-effects\/[^"]+">(.*?)<\/a>/)?.[1],
    ).not.toMatch(/<a /);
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
  proofs: [] as unknown[],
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
    l1Block: row("L1 block"),
    rollupVersion: row("Rollup version"),
    status: row("Status"),
    anchorTitle: html.includes("<h3>Ethereum anchor<"),
  };
};

describe("BlockDetailPage checkpoint row", () => {
  // The blocks below are of the current rollup unless a test says otherwise.
  beforeEach(() => {
    shown.chainInfo = { rollupVersion: 1n };
  });
  afterEach(() => {
    shown.chainInfo = undefined;
  });

  it("links the checkpoint with the block's position and count once the checkpoint lists the block", () => {
    expect(
      renderCheckpointRows(IN_CHECKPOINT, listing(BLOCK_SECOND_OF_SIX)),
    ).toMatchObject({
      checkpoint:
        '<a href="/checkpoints/33600">Checkpoint #33,600 · block 2 of 6</a>',
      // Finalized on Ethereum goes without saying.
      proposalTx: "<span>0xa5a5a5a5a5a5…a5a5a5a5a5a5</span>",
      status:
        '<span class="status-pill finalized"><span class="s-dot"></span>finalized</span>',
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
        `<a href="/checkpoints/33600">Checkpoint #33,600 · ${position}</a>`,
      );
    },
  );

  it("links the checkpoint with the block's position alone until the checkpoint arrives", () => {
    expect(renderCheckpointRows(IN_CHECKPOINT).checkpoint).toBe(
      '<a href="/checkpoints/33600">Checkpoint #33,600 · block 2</a>',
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
    ).toMatchObject({
      checkpoint:
        '<a href="/checkpoints/33600">Checkpoint #33,600 · block 7</a>',
      proposalTx: "<span>—</span>",
      proofTx: '<span class="mute">not proven yet</span>',
    });
  });

  it("shows a block without a checkpoint as not known, and claims no proof is coming", () => {
    expect(
      renderCheckpointRows({
        checkpointNumber: null,
        indexWithinCheckpoint: null,
        nativeStatus: "proven",
      }),
    ).toMatchObject({
      checkpoint: '<span class="mute">not known</span>',
      proposalTx: "<span>—</span>",
      proofTx: "<span>—</span>",
    });
  });

  it("shows the checkpoint number as plain text, and asks for no checkpoint, until the chain info names the current rollup", () => {
    shown.chainInfo = undefined;
    expect(
      renderCheckpointRows(
        { ...IN_CHECKPOINT, proofVerifiedOnL1: PROOF },
        { ...listing(BLOCK_SECOND_OF_SIX), proofs: [PROOF, PROOF] },
      ),
    ).toMatchObject({
      checkpoint: "Checkpoint #33,600 · block 2",
      proofTx: `<span>0x878787878787…878787878787</span><span class="mute"> · earliest finalized proof</span>`,
    });
  });

  it("shows an orphaned block's checkpoint number as plain text", () => {
    expect(
      renderCheckpointRows(
        { ...IN_CHECKPOINT, orphan: ORPHAN, proposedOnL1: undefined },
        listing([BLOCK]),
      ).checkpoint,
    ).toBe("Checkpoint #33,600 · block 2");
  });

  it("shows the checkpoint number and rollup version of a block of an older rollup as plain text, with no count", () => {
    shown.chainInfo = { rollupVersion: 2n };
    onTestFinished(() => {
      shown.chainInfo = undefined;
    });
    expect(
      renderCheckpointRows(IN_CHECKPOINT, listing(BLOCK_SECOND_OF_SIX)),
    ).toMatchObject({
      checkpoint: "Checkpoint #33,600 · block 2",
      rollupVersion: '1<span class="mute"> · current 2</span>',
    });
  });

  it("names the panel Ethereum anchor, gives the L1 block alone and no rollup version for the current rollup", () => {
    shown.chainInfo = { rollupVersion: 1n };
    onTestFinished(() => {
      shown.chainInfo = undefined;
    });
    expect(
      renderCheckpointRows(IN_CHECKPOINT, listing(BLOCK_SECOND_OF_SIX)),
    ).toMatchObject({
      anchorTitle: true,
      l1Block: "<span>#12,169,706</span>",
      rollupVersion: undefined,
    });
  });

  it("says when the block's proposal is not final on Ethereum yet", () => {
    expect(
      renderCheckpointRows({
        ...IN_CHECKPOINT,
        nativeStatus: "checkpointed",
        proposedOnL1: { ...PROPOSED_ON_L1, isFinalized: false },
      }).proposalTx,
    ).toBe(
      '<span>0xa5a5a5a5a5a5…a5a5a5a5a5a5</span><span class="mute"> · not yet finalized on Ethereum</span>',
    );
  });

  it("says that the node reports a proven block proven while its proof is not listed", () => {
    expect(
      renderCheckpointRows({ ...IN_CHECKPOINT, nativeStatus: "proven" })
        .proofTx,
    ).toBe(
      '<span class="mute">the node reports this block proven; its proof transaction is listed once Ethereum finalizes it</span>',
    );
  });

  it("says that no proof transaction is stored while a finalized block shows no proof", () => {
    expect(renderCheckpointRows(IN_CHECKPOINT).proofTx).toBe(
      `<span class="mute">${unlistedProofNote("finalized", "block")}</span>`,
    );
  });

  const PROOF = {
    proverId: `0x${"a0".repeat(20)}`,
    lastCheckpointNumber: 33608n,
    l1BlockNumber: 12169799n,
    l1BlockHash: `0x${"59".repeat(32)}`,
    l1BlockTimestamp: 1795108524000,
    l1TransactionHash: `0x${"87".repeat(32)}`,
    isFinalized: true,
  };

  it.each([
    [1, ""],
    [
      3,
      '<span class="mute"> · </span><a href="/checkpoints/33600#proofs">other proofs of its checkpoint</a>',
    ],
  ])(
    "calls the block's proof the earliest finalized one, and links other proofs of its checkpoint, neither counted nor called all, when it has %i",
    (count, link) => {
      expect(
        renderCheckpointRows(
          { ...IN_CHECKPOINT, proofVerifiedOnL1: PROOF },
          {
            ...listing(BLOCK_SECOND_OF_SIX),
            proofs: Array.from({ length: count }, () => PROOF),
          },
        ).proofTx,
      ).toBe(
        `<span>0x878787878787…878787878787</span><span class="mute"> · earliest finalized proof</span>${link}`,
      );
    },
  );
});

describe("BlockDetailPage parent and neighbour links", () => {
  // Block 7, of rollup version 1: its parent archive row and its previous/next
  // links, with the chain info naming the current rollup, or missing.
  const renderNavigation = (
    orphan: unknown,
    currentRollupVersion: bigint | undefined,
  ) => {
    shown.block = blockWith({ orphan });
    shown.heightRead = [];
    shown.chainInfo =
      currentRollupVersion === undefined
        ? undefined
        : { rollupVersion: currentRollupVersion };
    onTestFinished(() => {
      shown.chainInfo = undefined;
    });
    const html = renderToStaticMarkup(<BlockDetailPage />);
    return {
      parent: html.match(
        /<span class="k">Parent archive<\/span><span class="v">(.*?)<\/span><\/div>/,
      )?.[1],
      neighbours: html.match(/<div class="nav-pair">(.*?)<\/div>/)?.[1],
    };
  };

  it("links a canonical block's parent archive by height", () => {
    expect(renderNavigation(undefined, 1n).parent).toBe(
      `<a href="/blocks/6">${BLOCK}</a>`,
    );
  });

  it.each([
    [
      "an orphan whose parent was orphaned too",
      { ...ORPHAN, hasOrphanedParent: true },
      1n,
    ],
    ["an orphan whose parent is not known to be off the chain", ORPHAN, 1n],
    ["a block of an older rollup", undefined, 2n],
    ["a block whose rollup is not known yet", undefined, undefined],
  ])(
    "shows the parent archive of %s as text, since its height may open another block",
    (_, orphan, currentRollupVersion) => {
      expect(renderNavigation(orphan, currentRollupVersion).parent).toBe(BLOCK);
    },
  );

  it("names an orphan's previous and next as heights on the chain, not as blocks", () => {
    expect(renderNavigation(ORPHAN, 1n).neighbours).toBe(
      '<a href="/blocks/6" title="height #6 on the chain" aria-label="height #6 on the chain">‹ #6</a>' +
        '<a href="/blocks/8" title="height #8 on the chain" aria-label="height #8 on the chain">#8 ›</a>',
    );
    expect(renderNavigation(undefined, 1n).neighbours).toBe(
      '<a href="/blocks/6">‹ #6</a><a href="/blocks/8">#8 ›</a>',
    );
  });
});

describe("BlockDetailPage breadcrumb before the block loads", () => {
  it.each([
    ["loading", { isLoading: true }],
    ["failed", { isError: true, error: new Error("network") }],
    ["not found", { data: null }],
  ])(
    "names a block asked for by hash by its shortened hash, without #, while %s",
    (_, query) => {
      shown.blockQuery = query;
      onTestFinished(() => {
        shown.blockQuery = undefined;
      });

      expect(renderToStaticMarkup(<BlockDetailPage />)).toContain(
        "<nav>aztec-scan › blocks › 0xababab…ababab</nav>",
      );
    },
  );

  it("shows a block the API does not find as not found once the chain info names the rollup", () => {
    shown.blockQuery = { data: null };
    shown.chainInfo = { rollupVersion: 1n };
    onTestFinished(() => {
      shown.blockQuery = undefined;
      shown.chainInfo = undefined;
    });

    expect(renderToStaticMarkup(<BlockDetailPage />)).toContain(
      "block not found",
    );
  });

  it.each([
    ["a height by its height", "7", "#7"],
    [
      "anything else as typed, shortened, without #",
      "latest-block-of-the-chain",
      "latest-b…-chain",
    ],
  ])("names a block asked for by %s", (_, param, crumb) => {
    shown.param = param;
    shown.blockQuery = { data: undefined };
    onTestFinished(() => {
      shown.param = undefined;
      shown.blockQuery = undefined;
    });

    expect(renderToStaticMarkup(<BlockDetailPage />)).toContain(
      `<nav>aztec-scan › blocks › ${crumb}</nav>`,
    );
  });
});
