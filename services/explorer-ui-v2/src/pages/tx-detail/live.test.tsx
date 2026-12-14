import { AxiosError, type AxiosAdapter, type AxiosResponse } from "axios";
import { type ReactNode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FakeDocument, findAll } from "~/test-support/fake-dom";

// The page mounted with its real lookups, query defaults and websocket
// handler; only the API answers and the frames are made up. Render-only
// tests cannot show what a page fetches, or what it shows while a lookup is
// in flight.

const TX = vi.hoisted(() => `0x${"cd".repeat(32)}`);
// react-dom reads `window`; react-query decides at import whether it runs on
// a server, where it never polls.
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
  useParams: () => ({ hash: TX }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useChainInfo: () => ({ data: undefined }),
  usePublicCallRequestsByTxHash: () => ({ data: [] }),
}));
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { QueryClientProvider } = await import("@tanstack/react-query");
const { createRoot } = await import("react-dom/client");
const { TxDetailPage } = await import("./index");
const { default: client } = await import("~/api/client");
const { createFrameHandler } = await import(
  "~/hooks/websocket/message-callbacks"
);
const { createQueryClient } = await import("~/providers/query-client");

vi.useFakeTimers({ now: 1_800_000_000_000 });
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const EFFECT = (isOrphaned: boolean, blockByte = "ab") => ({
  txHash: TX,
  blockHash: `0x${blockByte.repeat(32)}`,
  blockHeight: "7",
  isOrphaned,
  timestamp: 1_700_000_000_000,
  txBirthTimestamp: 1_699_999_000_000,
  transactionFee: "1000",
  revertCode: { code: 0 },
  noteHashes: [],
  nullifiers: [],
  l2ToL1Msgs: [],
  publicDataWrites: [],
  privateLogs: [],
  publicLogs: [],
  contractClassLogs: [],
});
const PENDING = {
  txHash: TX,
  feePayer: `0x${"0e".repeat(32)}`,
  birthTimestamp: 1_699_999_000_000,
};
const DROPPED = (dropReason: string) => ({
  txHash: TX,
  createdAsPendingAt: 1_699_999_000_000,
  droppedAt: 1_700_000_100_000,
  dropReason,
});

/** A `txs` frame about another tx. */
const OTHER_TX = { txs: [{ ...PENDING, txHash: `0x${"99".repeat(32)}` }] };

type Lookup = "effect" | "pending" | "dropped";
/** A lookup the API fails with a 503. */
const DOWN = Symbol("down");
/** The rows the API holds for the tx; a missing one answers 404. */
type Rows = Partial<Record<Lookup, unknown>>;
const LOOKUP_OF: Record<string, Lookup> = {
  [`/l2/tx-effects/${TX}`]: "effect",
  [`/l2/txs/${TX}`]: "pending",
  [`/l2/dropped-txs/${TX}`]: "dropped",
};
const EVEN = { effect: 20, pending: 20, dropped: 20 };
// The pending and dropped rows answer before the effect does.
const EFFECT_SLOWEST = { effect: 40, pending: 5, dropped: 5 };

const mountPage = (rows: Rows, latency = EVEN) => {
  let held = rows;
  const sent = { effect: 0, pending: 0, dropped: 0 };
  client.defaults.adapter = ((config) => {
    const lookup = LOOKUP_OF[config.url ?? ""];
    sent[lookup] += 1;
    const row = held[lookup];
    return new Promise((resolve, reject) =>
      setTimeout(() => {
        const status = row === DOWN ? 503 : row === undefined ? 404 : 200;
        const response: AxiosResponse = {
          data: status === 200 ? row : "failed",
          status,
          statusText: "",
          headers: {},
          config,
        };
        if (status === 200) {
          resolve(response);
        } else {
          reject(
            new AxiosError(
              `Request failed with status code ${status}`,
              status === 404
                ? AxiosError.ERR_BAD_REQUEST
                : AxiosError.ERR_BAD_RESPONSE,
              config,
              {},
              response,
            ),
          );
        }
      }, latency[lookup]),
    );
  }) as AxiosAdapter;
  const queryClient = createQueryClient();
  const onFrame = createFrameHandler(queryClient);
  const container = new FakeDocument().createElement("div");
  let root: ReturnType<typeof createRoot> | undefined;
  const visit = () => {
    const next = createRoot(container as unknown as Element);
    root = next;
    act(() => {
      next.render(
        <QueryClientProvider client={queryClient}>
          <TxDetailPage />
        </QueryClientProvider>,
      );
    });
  };
  visit();
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  /** The status the page shows, "not found", or "" while it shows neither. */
  const shown = () => {
    const [pill] = findAll(
      container,
      (element) =>
        element.getAttribute("class")?.startsWith("status-pill ") ?? false,
    );
    return (
      pill?.getAttribute("class")?.slice("status-pill ".length) ??
      (container.textContent.includes("tx not found") ? "not found" : "")
    );
  };
  return {
    advance,
    shown,
    text: () => container.textContent,
    hold: (next: Rows) => {
      held = next;
    },
    frame: (body: unknown) => onFrame(JSON.stringify(body)),
    /** A new block: its block frame, then its tips frame 50 ms later. */
    block: async () => {
      onFrame(JSON.stringify({ block: {} }));
      await advance(50);
      onFrame(JSON.stringify({ l2Tips: {} }));
    },
    /** Every change of what the page shows over the next `ms`. */
    watch: async (ms: number) => {
      const seen = [shown()];
      for (let elapsed = 0; elapsed < ms; elapsed++) {
        await advance(1);
        if (shown() !== seen[seen.length - 1]) {
          seen.push(shown());
        }
      }
      return seen;
    },
    sent: () => sent.effect + sent.pending + sent.dropped,
    sentTo: () => ({ ...sent }),
    /** Leaves the page and comes back, with what the cache kept. */
    revisit: () => {
      act(() => {
        root?.unmount();
      });
      visit();
    },
    unmount: () => {
      act(() => {
        root?.unmount();
      });
      queryClient.clear();
    },
  };
};

describe("the tx page, live", () => {
  it("shows a pending tx as mined on the block that mines it, never as not found in between", async () => {
    const page = mountPage({ pending: PENDING }, EFFECT_SLOWEST);
    await page.advance(1_000);
    const before = page.shown();

    page.hold({ effect: EFFECT(false) });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect({ before, seen }).toEqual({
      before: "pending",
      seen: ["pending", "mined"],
    });
  });

  it("shows a pending tx's drop on the next tips frame, though a drop sends no frame, reading the dropped row once", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);
    const before = page.sentTo();

    page.hold({ dropped: DROPPED("expired") });
    page.frame({ l2Tips: {} });
    // In 1 ms steps, so the page reacts to each answer as it lands.
    await page.watch(1_000);
    const shown = page.shown();
    const after = page.sentTo();
    page.unmount();

    expect({ shown, dropReads: after.dropped - before.dropped }).toEqual({
      shown: "dropped",
      dropReads: 1,
    });
  });

  it("shows a pending tx's drop when a txs frame finds its pending row gone, without waiting for a block", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);

    page.hold({ dropped: DROPPED("expired") });
    page.frame(OTHER_TX);
    await page.watch(1_000);
    const shown = page.shown();
    page.unmount();

    expect(shown).toBe("dropped");
  });

  it("shows a pending tx as mined when its block is stored between a refresh's effect and pending reads, not as not found until the next block", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);

    await page.block();
    // The refresh reads the effect 250 ms after the block frame, before the
    // block is stored, and the pending row 20 ms later, after it.
    await page.advance(205);
    page.hold({ effect: EFFECT(false) });
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["pending", "not found", "mined"]);
  });

  it("shows a mined tx that a reorg orphaned while the visitor was away as mined, then as dropped on the next block", async () => {
    const page = mountPage({ effect: EFFECT(false) });
    await page.advance(1_000);

    page.hold({ effect: EFFECT(true), dropped: DROPPED("orphaned") });
    page.revisit();
    const back = await page.watch(1_000);
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect({ back, seen }).toEqual({
      back: ["mined"],
      seen: ["mined", "dropped"],
    });
  });

  it("keeps a mined tx confirmed while its effect cannot be read, so a drop it no longer has is not shown over its resubmission", async () => {
    const page = mountPage({ effect: EFFECT(false) });
    await page.advance(1_000);

    // A reorg with no frame drops it, while the API fails the effect's polls.
    page.hold({ effect: DOWN, dropped: DROPPED("orphaned") });
    await page.advance(65_000);
    // Resubmitted: the drop row goes, and a txs frame follows.
    page.hold({ effect: DOWN, pending: PENDING });
    page.frame(OTHER_TX);
    await page.advance(1_000);
    // The API answers again, with the effect orphaned.
    page.hold({ effect: EFFECT(true), pending: PENDING });
    const seen = [page.shown()];
    for (let step = 0; step < 700; step++) {
      await page.advance(100);
      if (page.shown() !== seen[seen.length - 1]) {
        seen.push(page.shown());
      }
    }
    page.unmount();

    expect(seen).toEqual(["mined", "orphaned", "pending"]);
  });

  it("keeps the drop of a tx orphaned while the visitor was away while the effect cannot be read, and shows it once the effect reads orphaned", async () => {
    const page = mountPage({ effect: EFFECT(false) });
    await page.advance(1_000);

    page.hold({ effect: DOWN, dropped: DROPPED("orphaned") });
    page.revisit();
    await page.block();
    // The effect fails, is retried a second later, and fails again.
    const failing = await page.watch(3_000);
    page.hold({ effect: EFFECT(true), dropped: DROPPED("orphaned") });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect({ failing, seen }).toEqual({
      failing: ["mined"],
      seen: ["mined", "dropped"],
    });
  });

  it("shows a mined tx that a reorg orphans with its drop, never with the pending row it had before it was mined, and as mined again when a block takes it back", async () => {
    const page = mountPage({ pending: PENDING }, EFFECT_SLOWEST);
    await page.advance(1_000);
    // Mined in a catch-up block, which sends no frame: the effect's own poll
    // finds it, and nothing asks for the pending row again.
    page.hold({ effect: EFFECT(false) });
    await page.advance(6_000);
    const mined = page.shown();

    page.hold({ effect: EFFECT(true), dropped: DROPPED("orphaned") });
    await page.block();
    const reorged = await page.watch(1_000);
    const orphanedPanel = page.text().includes("in an orphaned block");
    page.hold({ effect: EFFECT(false, "ef") });
    await page.block();
    const remined = await page.watch(1_000);
    page.unmount();

    expect({ mined, reorged, orphanedPanel, remined }).toEqual({
      mined: "mined",
      reorged: ["mined", "orphaned", "dropped"],
      orphanedPanel: true,
      remined: ["dropped", "mined"],
    });
  });

  it("shows an unknown hash as pending on the txs frame that announces it, then as mined on the block that mines it", async () => {
    const page = mountPage({});
    await page.advance(1_000);
    const unknown = page.shown();

    page.hold({ pending: PENDING });
    page.frame({ txs: [PENDING] });
    await page.advance(1_000);
    const announced = page.shown();
    page.hold({ effect: EFFECT(false) });
    await page.block();
    await page.advance(1_000);
    const mined = page.shown();
    page.unmount();

    expect([unknown, announced, mined]).toEqual([
      "not found",
      "pending",
      "mined",
    ]);
  });
});

// By-hash requests one page view sends, each count from its own mount:
// on mount, for one block (its block and tips frames 50 ms apart), for one
// txs frame about another tx, in a minute without frames, and in an hour
// with a block every 36 s and a txs frame about another tx between blocks.
type Requests = {
  mount: number;
  block: number;
  txsFrame: number;
  quietMinute: number;
  hour: number;
};
const STATES: Record<string, { rows: Rows; requests: Requests }> = {
  // Pending and dropped are not asked while the effect is on the chain.
  mined: {
    rows: { effect: EFFECT(false) },
    requests: { mount: 3, block: 1, txsFrame: 0, quietMinute: 1, hour: 100 },
  },
  // The effect's 5 s poll looks for a catch-up block, which sends no frame.
  pending: {
    rows: { pending: PENDING },
    requests: { mount: 3, block: 3, txsFrame: 1, quietMinute: 11, hour: 1100 },
  },
  dropped: {
    rows: { dropped: DROPPED("expired") },
    requests: { mount: 3, block: 3, txsFrame: 1, quietMinute: 1, hour: 400 },
  },
  unknown: {
    rows: {},
    requests: { mount: 3, block: 3, txsFrame: 1, quietMinute: 1, hour: 400 },
  },
  "orphaned by a reorg": {
    rows: { effect: EFFECT(true), dropped: DROPPED("orphaned") },
    requests: { mount: 3, block: 3, txsFrame: 1, quietMinute: 6, hour: 700 },
  },
};

const count = async (
  rows: Rows,
  run: (page: ReturnType<typeof mountPage>) => Promise<void>,
) => {
  const page = mountPage(rows);
  await page.advance(3_000);
  const before = page.sent();
  await run(page);
  const sent = page.sent() - before;
  page.unmount();
  return sent;
};

const requestsOf = async (rows: Rows): Promise<Requests> => {
  const page = mountPage(rows);
  await page.advance(3_000);
  const mount = page.sent();
  page.unmount();
  return {
    mount,
    block: await count(rows, async (page) => {
      await page.block();
      await page.advance(2_950);
    }),
    txsFrame: await count(rows, async (page) => {
      page.frame(OTHER_TX);
      await page.advance(3_000);
    }),
    quietMinute: await count(rows, (page) => page.advance(60_000)),
    hour: await count(rows, async (page) => {
      for (let block = 0; block < 100; block++) {
        await page.block();
        await page.advance(17_950);
        page.frame(OTHER_TX);
        await page.advance(18_000);
      }
    }),
  };
};

describe("the tx page's requests", () => {
  it.each(Object.keys(STATES))("%s", async (state) => {
    const { rows, requests } = STATES[state];
    expect(await requestsOf(rows)).toEqual(requests);
  });
});
