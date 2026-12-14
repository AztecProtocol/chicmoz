import { AxiosError, type AxiosAdapter, type AxiosResponse } from "axios";
import { type ReactNode, act, startTransition } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FakeDocument, click, findAll } from "~/test-support/fake-dom";

// The page mounted with its real lookups, query defaults and websocket
// handler; only the API answers and the frames are made up. Render-only
// tests cannot show what a page fetches, or what it shows while a lookup is
// in flight.

const TX = vi.hoisted(() => `0x${"cd".repeat(32)}`);
/** The hash in the URL, and a promise the page's header suspends on. */
const route = vi.hoisted(() => ({
  hash: "",
  suspend: undefined as Promise<never> | undefined,
}));
// react-dom reads `window`; react-query decides at import whether it runs on
// a server, where it never polls.
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
  useParams: () => ({ hash: route.hash }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => {
    if (route.suspend) {
      throw route.suspend;
    }
    return null;
  },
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

const OTHER_HASH = `0x${"99".repeat(32)}`;
/** A `txs` frame about another tx. */
const OTHER_TX = { txs: [{ ...PENDING, txHash: OTHER_HASH }] };

type Lookup = "effect" | "pending" | "dropped";
/** A lookup the API fails with a 503. */
const DOWN = Symbol("down");
/** A lookup the API never answers. */
const STALL = Symbol("stall");
/** The rows the API holds for the tx; a missing one answers 404. */
type Rows = Partial<Record<Lookup, unknown>>;
const LOOKUP_OF: Record<string, Lookup> = {
  [`/l2/tx-effects/${TX}`]: "effect",
  [`/l2/txs/${TX}`]: "pending",
  [`/l2/dropped-txs/${TX}`]: "dropped",
};
const EVEN = { effect: 20, pending: 20, dropped: 20 };
const STEP_MS = 100;
// The pending and dropped rows answer before the effect does.
const EFFECT_SLOWEST = { effect: 40, pending: 5, dropped: 5 };

const mountPage = (rows: Rows, latency = EVEN) => {
  let held = rows;
  route.hash = TX;
  route.suspend = undefined;
  const sent = { effect: 0, pending: 0, dropped: 0 };
  client.defaults.adapter = ((config) => {
    // Another tx's lookups find nothing.
    const lookup: Lookup | undefined = LOOKUP_OF[config.url ?? ""];
    if (lookup) {
      sent[lookup] += 1;
    }
    const row = lookup && held[lookup];
    if (row === STALL) {
      return new Promise<never>(() => undefined);
    }
    return new Promise((resolve, reject) =>
      setTimeout(
        () => {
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
        },
        latency[lookup ?? "effect"],
      ),
    );
  }) as AxiosAdapter;
  const queryClient = createQueryClient();
  const onFrame = createFrameHandler(queryClient);
  const container = new FakeDocument().createElement("div");
  let root: ReturnType<typeof createRoot> | undefined;
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <TxDetailPage />
    </QueryClientProvider>
  );
  const visit = () => {
    const next = createRoot(container as unknown as Element);
    root = next;
    act(() => {
      next.render(tree());
    });
  };
  visit();
  // In steps, so the page renders between answers as a browser would: one
  // act would hold every render, and what a render starts, to its end.
  const advance = async (ms: number) => {
    for (let left = ms; left > 0; left -= STEP_MS) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, left));
      });
    }
  };
  const retryButton = () => {
    const [button] = findAll(
      container,
      (element) => element.getAttribute("class") === "empty-state-retry",
    );
    return button;
  };
  /** The status the page shows, or which of its other lines. */
  const shown = () => {
    const [pill] = findAll(
      container,
      (element) =>
        element.getAttribute("class")?.startsWith("status-pill ") ?? false,
    );
    const text = container.textContent;
    return (
      pill?.getAttribute("class")?.slice("status-pill ".length) ??
      (text.includes("tx not found")
        ? "not found"
        : text.includes("loading tx")
          ? "loading"
          : text.includes("couldn't load tx")
            ? "couldn't load"
            : text.includes("retrying")
              ? "retrying"
              : "")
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
    /** Each change of what the page shows over the next `ms`, with its time. */
    timeline: async (ms: number, step = 1) => {
      const seen = [`0 ${shown()}`];
      for (let elapsed = step; elapsed <= ms; elapsed += step) {
        await advance(step);
        if (!seen[seen.length - 1].endsWith(` ${shown()}`)) {
          seen.push(`${elapsed} ${shown()}`);
        }
      }
      return seen;
    },
    retry: () => {
      act(() => {
        click(retryButton());
      });
    },
    /**
     * Clicks retry at the end of `ms` in which the page does not render, as a
     * click lands before the page renders what the cache already holds.
     */
    retryUnrendered: async (ms: number, next: Rows) => {
      const button = retryButton();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        held = next;
        click(button);
      });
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
    /** Shows another hash in the same page, as a link or going back does. */
    goTo: (hash: string) => {
      route.hash = hash;
      act(() => {
        root?.render(tree());
      });
    },
    /** Starts showing `hash` in a transition that suspends, so React never commits it. */
    abandonedGoTo: (hash: string) => {
      const shownHash = route.hash;
      route.hash = hash;
      route.suspend = new Promise<never>(() => undefined);
      act(() => {
        startTransition(() => {
          root?.render(tree());
        });
      });
      route.hash = shownHash;
      route.suspend = undefined;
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

  it("shows a pending tx as mined, never as not found, when its pending row is found gone before its effect is read again", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);

    // Mined; a txs frame about another tx reads the pending row first.
    page.hold({ effect: EFFECT(false) });
    page.frame(OTHER_TX);
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["pending", "mined"]);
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

    expect(seen).toEqual(["mined", "pending"]);
  });

  it("shows a mined tx that a reorg orphaned while the visitor was away as mined, reading no row, while its effect cannot be read, and as dropped once the effect reads orphaned", async () => {
    const page = mountPage({ effect: EFFECT(false) });
    await page.advance(1_000);

    page.hold({ effect: DOWN, dropped: DROPPED("orphaned") });
    page.revisit();
    const before = page.sentTo().dropped;
    await page.block();
    // The effect fails, is retried a second later, and fails again.
    const failing = await page.watch(3_000);
    const dropReads = page.sentTo().dropped - before;
    page.hold({ effect: EFFECT(true), dropped: DROPPED("orphaned") });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect({ failing, dropReads, seen }).toEqual({
      failing: ["mined"],
      dropReads: 0,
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
      reorged: ["mined", "dropped"],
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

  it("shows a pending tx's drop on the next block while every read of its effect stalls", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);

    page.hold({ effect: STALL, dropped: DROPPED("expired") });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["pending", "dropped"]);
  });

  it("shows a mined tx that a reorg orphans, with no pending or dropped row, as orphaned once those lookups answer", async () => {
    const page = mountPage({ effect: EFFECT(false) });
    await page.advance(1_000);

    page.hold({ effect: EFFECT(true) });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["mined", "orphaned"]);
  });

  it("re-reads each other lookup once, not in a loop, while it keeps a pending row that went and the effect read keeps failing", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);
    const before = page.sentTo();

    page.hold({ effect: DOWN });
    page.frame(OTHER_TX);
    await page.advance(30_000);
    const after = page.sentTo();
    const shown = page.shown();
    page.unmount();

    // The effect's re-read and its one retry.
    expect({
      shown,
      effect: after.effect - before.effect,
      dropped: after.dropped - before.dropped,
    }).toEqual({ shown: "pending", effect: 2, dropped: 1 });
  });

  it.each([
    [
      "at the txs frame that announces it",
      { pending: PENDING },
      { atFrame: ["dropped", "pending"], atBlock: ["pending"] },
    ],
    [
      "at the next block while the API still serves its drop from its cache",
      { pending: PENDING, dropped: DROPPED("expired") },
      { atFrame: ["dropped"], atBlock: ["dropped", "pending"] },
    ],
  ])(
    "shows a resubmitted tx as pending %s, never as not found",
    async (_, rows, expected) => {
      const page = mountPage({ dropped: DROPPED("expired") });
      await page.advance(1_000);

      page.hold(rows);
      page.frame({ txs: [PENDING] });
      const atFrame = await page.watch(1_000);
      page.hold({ pending: PENDING });
      await page.block();
      const atBlock = await page.watch(1_000);
      page.unmount();

      expect({ atFrame, atBlock }).toEqual(expected);
    },
  );

  it("shows a resubmitted tx as pending, never as not found, when a block's dropped read answers before its pending read", async () => {
    const page = mountPage(
      { dropped: DROPPED("expired") },
      { effect: 20, pending: 40, dropped: 5 },
    );
    await page.advance(1_000);

    page.hold({ pending: PENDING });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["dropped", "pending"]);
  });

  it("shows a pending tx as mined when its pending row goes after every read of its effect failed", async () => {
    const page = mountPage({ effect: DOWN, pending: PENDING });
    await page.advance(3_000);

    page.hold({ effect: EFFECT(false) });
    page.frame(OTHER_TX);
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["pending", "mined"]);
  });

  it("keeps a held status when React abandons a render of the page for another tx", async () => {
    const page = mountPage({ pending: PENDING });
    await page.advance(1_000);
    // The pending row goes while every effect read stalls: pending is held.
    page.hold({ effect: STALL });
    page.frame(OTHER_TX);
    await page.advance(1_000);
    const held = page.shown();

    page.abandonedGoTo(OTHER_HASH);
    page.goTo(TX);
    await page.advance(100);
    const back = page.shown();
    page.unmount();

    expect({ held, back }).toEqual({ held: "pending", back: "pending" });
  });

  it("reads no drop again for txs frames about other txs while a drop is shown over the pending row the API still serves", async () => {
    const page = mountPage({ pending: PENDING, dropped: DROPPED("expired") });
    await page.advance(1_000);
    const before = page.sentTo().dropped;

    const pendingBefore = page.sentTo().pending;

    for (let frame = 0; frame < 3; frame++) {
      page.frame(OTHER_TX);
      await page.advance(1_000);
    }
    const shown = page.shown();
    const dropReads = page.sentTo().dropped - before;
    const pendingReads = page.sentTo().pending - pendingBefore;
    page.unmount();

    expect({ shown, dropReads, pendingReads }).toEqual({
      shown: "dropped",
      dropReads: 0,
      pendingReads: 3,
    });
  });
});

describe("the tx page's first load", () => {
  // Each lookup answers in 20 ms; a tx whose effect is not on the chain
  // needs its pending and dropped rows too.
  it.each([
    ["mined", { effect: EFFECT(false) }, ["0 loading", "21 mined"]],
    ["pending", { pending: PENDING }, ["0 loading", "42 pending"]],
    ["dropped", { dropped: DROPPED("expired") }, ["0 loading", "42 dropped"]],
    ["unknown", {}, ["0 loading", "42 not found"]],
    ["orphaned", { effect: EFFECT(true) }, ["0 loading", "42 orphaned"]],
    [
      "orphaned and dropped",
      { effect: EFFECT(true), dropped: DROPPED("orphaned") },
      ["0 loading", "42 dropped"],
    ],
  ])(
    "shows a loading line, never 'tx not found', until a %s tx's status is known",
    async (_, rows, expected) => {
      const page = mountPage(rows);
      const seen = await page.timeline(100);
      page.unmount();

      expect(seen).toEqual(expected);
    },
  );

  it("shows a dropped tx whose pending row the API still serves as dropped, never as pending, when the pending row answers first", async () => {
    const page = mountPage(
      { pending: PENDING, dropped: DROPPED("expired") },
      { effect: 20, pending: 5, dropped: 40 },
    );
    const seen = await page.timeline(100);
    page.unmount();

    expect(seen).toEqual(["0 loading", "62 dropped"]);
  });

  it.each([
    ["never answers", STALL, ["0 loading", "5030 pending"]],
    ["fails", DOWN, ["0 loading", "60 pending"]],
  ])(
    "shows a pending tx when its first effect read %s",
    async (_, effect, expected) => {
      const page = mountPage({ effect, pending: PENDING });
      const seen = await page.timeline(11_000, 10);
      page.unmount();

      expect(seen).toEqual(expected);
    },
  );

  it.each([
    ["never answers", STALL, ["0 loading", "10000 couldn't load"]],
    ["fails", DOWN, ["0 loading", "1050 couldn't load"]],
  ])(
    "offers a retry, not an endless loading line, when nothing is found and the first effect read %s; the retry shows at once that it is retrying, and reads it again",
    async (_, effect, expected) => {
      const page = mountPage({ effect });
      const seen = await page.timeline(11_000, 10);
      const before = page.sentTo().effect;
      page.hold({});
      page.retry();
      const retried = await page.watch(1_000);
      const reads = page.sentTo().effect - before;
      page.unmount();

      expect({ seen, retried, reads }).toEqual({
        seen: expected,
        retried: ["retrying", "not found"],
        reads: 1,
      });
    },
  );

  it.each([
    ["never answers", STALL, ["0 loading", "10000 pending"]],
    ["fails", DOWN, ["0 loading", "1080 pending"]],
  ])(
    "shows a pending tx as pending, not as couldn't load, when its dropped read %s",
    async (_, dropped, expected) => {
      const page = mountPage({ pending: PENDING, dropped });
      const seen = await page.timeline(11_000, 10);
      page.unmount();

      expect(seen).toEqual(expected);
    },
  );

  it("offers a retry, not 'tx not found', when the visitor comes back to a hash nothing was found for and every read fails", async () => {
    const page = mountPage({});
    await page.advance(1_000);
    const first = page.shown();

    page.hold({ effect: DOWN, pending: DOWN, dropped: DOWN });
    page.revisit();
    const back = await page.watch(3_000);
    page.unmount();

    expect({ first, back }).toEqual({
      first: "not found",
      back: ["loading", "couldn't load"],
    });
  });

  it("keeps offering the retry while a refresh is out after every read failed, and shows at once that the retry is retrying", async () => {
    const page = mountPage({ effect: DOWN, pending: DOWN, dropped: DOWN });
    await page.advance(3_000);

    page.hold({ effect: STALL, pending: STALL, dropped: STALL });
    await page.block();
    const refreshing = await page.timeline(9_000, 10);
    page.hold({});
    page.retry();
    const retried = await page.watch(1_000);
    page.unmount();

    expect({ refreshing, retried }).toEqual({
      refreshing: ["0 couldn't load"],
      retried: ["retrying", "not found"],
    });
  });

  it("counts no failure from before a retry against it, though the page had not shown that failure at the click", async () => {
    const page = mountPage({ effect: DOWN, pending: DOWN, dropped: DOWN });
    await page.advance(3_000);

    // A block's refresh fails again; the retry lands before the page renders it.
    await page.block();
    await page.retryUnrendered(2_000, {});
    const retried = await page.watch(1_000);
    page.unmount();

    expect(retried).toEqual(["retrying", "not found"]);
  });

  it("shows a dropped tx as dropped, never as pending, when the API still serves its pending row after a failed first load", async () => {
    const page = mountPage(
      { effect: DOWN, pending: DOWN, dropped: DOWN },
      { effect: 20, pending: 5, dropped: 135 },
    );
    await page.advance(3_000);

    page.hold({ pending: PENDING, dropped: DROPPED("expired") });
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect(seen).toEqual(["couldn't load", "dropped"]);
  });

  it("starts a new wait when the visitor comes back to a tx the page could not load", async () => {
    const page = mountPage({ effect: DOWN });
    await page.advance(11_000);
    const left = page.shown();

    page.goTo(OTHER_HASH);
    await page.advance(1_000);
    page.hold({ effect: EFFECT(false) });
    page.goTo(TX);
    const back = await page.watch(1_000);
    page.unmount();

    expect({ left, back }).toEqual({
      left: "couldn't load",
      back: ["loading", "mined"],
    });
  });

  it("shows a tx mined between its first two reads as not found until the next block's refresh, with no reload", async () => {
    const page = mountPage({});
    await page.advance(10);
    page.hold({ effect: EFFECT(false) });
    const first = await page.watch(1_000);
    await page.block();
    const seen = await page.watch(1_000);
    page.unmount();

    expect({ first, seen }).toEqual({
      first: ["loading", "not found"],
      seen: ["not found", "mined"],
    });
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
  // Pending and dropped are asked only once the effect is not on the chain.
  mined: {
    rows: { effect: EFFECT(false) },
    requests: { mount: 1, block: 1, txsFrame: 0, quietMinute: 1, hour: 100 },
  },
  // The effect's 5 s poll looks for a catch-up block, which sends no frame.
  pending: {
    rows: { pending: PENDING },
    requests: { mount: 3, block: 3, txsFrame: 2, quietMinute: 12, hour: 1100 },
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
