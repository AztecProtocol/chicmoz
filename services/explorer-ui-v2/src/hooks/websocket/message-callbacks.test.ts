import { afterAll, describe, expect, it, vi } from "vitest";

// react-query decides at import whether it runs on a server, where it never
// refetches on its own; the API modules read the env at import.
vi.stubGlobal("window", {});
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
const { createFrameHandler, readFrame, refreshFor, FRAME_MERGE_MS } =
  await import("./message-callbacks");
const { queryKeyGenerator: keys } = await import("~/hooks/api");

vi.useFakeTimers();
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const TX = `0x${"cd".repeat(32)}`;

// One query under each key a frame refreshes, as the pages build them.
const CHAIN_VIEWS = [
  keys.latestBlock,
  keys.latestTableBlocks,
  keys.latestTableBlocksByStatus("proposed"),
  keys.latestTableBlocksRange(1, 20),
  keys.blocksByNativeStatus,
  keys.l2TipsHealth,
  keys.reorgs,
  keys.orphanedBlocks,
  keys.paginatedTableBlocks(2, 20, undefined),
  keys.blockByHeight("7"),
  keys.checkpoint("33600"),
  keys.checkpoints("33600", 21),
  keys.epoch("1058"),
  keys.epochs("1058", 11),
  keys.txEffectsByBlockHeight(7),
  keys.txEffectByHash(TX),
  keys.pendingTxsByHash(TX),
  keys.droppedTxByHash(TX),
  keys.contractInstance(TX),
  keys.deployedContractInstances(TX),
  keys.latestContractInstances,
  keys.paginatedContractInstances(20, 20, "all"),
];
const TXS_VIEWS = [keys.latestTableTxEffects, keys.pendingTxs];
const STATS_VIEWS = [keys.averageFees, keys.totalTxEffects];

/** Mounted queries over `views`, each counting its fetches. */
const watch = async (views: readonly (readonly unknown[])[]) => {
  const queryClient = new QueryClient();
  const fetches = new Map<string, number>();
  const unsubscribes = views.map((queryKey) =>
    new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => {
        const name = JSON.stringify(queryKey);
        fetches.set(name, (fetches.get(name) ?? 0) + 1);
        return null;
      },
      staleTime: Infinity,
    }).subscribe(() => undefined),
  );
  await vi.advanceTimersByTimeAsync(0);
  fetches.clear();
  return {
    queryClient,
    fetchesOf: (view: readonly unknown[]) =>
      fetches.get(JSON.stringify(view)) ?? 0,
    stop: () => unsubscribes.forEach((unsubscribe) => unsubscribe()),
  };
};

describe("createFrameHandler", () => {
  it("fetches each query once for a block frame and the tips frame that follows it", async () => {
    const views = [...CHAIN_VIEWS, ...TXS_VIEWS, ...STATS_VIEWS];
    const { queryClient, fetchesOf, stop } = await watch(views);
    const onFrame = createFrameHandler(queryClient);

    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(50);
    onFrame(JSON.stringify({ l2Tips: {} }));
    onFrame(JSON.stringify({ txs: [{ txHash: TX }] }));
    onFrame(JSON.stringify({ topic: "stats" }));
    await vi.advanceTimersByTimeAsync(FRAME_MERGE_MS);
    const once = views.map(fetchesOf);
    // A frame after the refresh is not lost to it.
    onFrame(JSON.stringify({ l2Tips: {} }));
    await vi.advanceTimersByTimeAsync(FRAME_MERGE_MS);
    const again = CHAIN_VIEWS.map(fetchesOf);
    stop();

    expect({ once, again }).toEqual({
      once: views.map(() => 1),
      again: CHAIN_VIEWS.map(() => 2),
    });
  });

  it("refetches a tx's effect before its pending and dropped rows, so a mined tx is never shown as not found between them", async () => {
    const queryClient = new QueryClient();
    const events: string[] = [];
    const lookup = (name: string) => async () => {
      events.push(`${name} sent`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push(`${name} answered`);
      return null;
    };
    const unsubscribes = [
      [keys.pendingTxsByHash(TX), "pending"],
      [keys.droppedTxByHash(TX), "dropped"],
      [keys.txEffectByHash(TX), "effect"],
    ].map(([queryKey, name]) =>
      new QueryObserver(queryClient, {
        queryKey: queryKey as unknown[],
        queryFn: lookup(name as string),
        staleTime: Infinity,
      }).subscribe(() => undefined),
    );
    await vi.advanceTimersByTimeAsync(100);
    events.length = 0;

    createFrameHandler(queryClient)(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(FRAME_MERGE_MS + 100);
    unsubscribes.forEach((unsubscribe) => unsubscribe());

    expect(events.slice(0, 3)).toEqual([
      "effect sent",
      "effect answered",
      "pending sent",
    ]);
  });

  it.each(["null", "[]", JSON.stringify({ topic: 7 }), "not json"])(
    "asks for no refresh, and does not throw, on the frame %s",
    (raw) => {
      const none = { chain: false, txs: false, stats: false };
      expect(readFrame(raw) ?? none).toEqual(none);
    },
  );
});

describe("refreshFor", () => {
  it.each([{ block: {} }, { l2Tips: {} }])(
    "marks the checkpoint and epoch details and lists stale on %j",
    async (frame) => {
      const queryClient = new QueryClient();
      const views = [
        keys.checkpoint("33600"),
        keys.checkpoints("33600", 21),
        keys.epoch("1058"),
        keys.epochs("1058", 11),
      ];
      for (const key of views) {
        queryClient.setQueryData(key, null);
      }
      const updates = readFrame(JSON.stringify(frame));
      if (!updates) {
        throw new Error("unreadable frame");
      }
      await refreshFor(queryClient, updates);
      expect(
        views.map((key) => queryClient.getQueryState(key)?.isInvalidated),
      ).toEqual([true, true, true, true]);
    },
  );
});
