import { afterAll, describe, expect, it, vi } from "vitest";

// react-query decides at import whether it runs on a server, where it never
// refetches on its own; the API modules read the env at import.
vi.stubGlobal("window", {});
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
const {
  createFrameHandler,
  readFrame,
  refreshFor,
  FRAME_MERGE_MS,
  REFRESH_WAIT_MS,
} = await import("./message-callbacks");
const { queryKeyGenerator: keys } = await import("~/hooks/api");

vi.useFakeTimers();
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const TX = `0x${"cd".repeat(32)}`;
const OTHER_TX = `0x${"ef".repeat(32)}`;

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

const NEVER = Number.POSITIVE_INFINITY;

/**
 * Mounted queries that answer `null` after their latency, by request (the
 * mount's is 0), logging each request's start and answer in ms since
 * `start()`. A request whose latency is NEVER never answers.
 */
const watchTimed = async (
  views: [readonly unknown[], string, number | ((call: number) => number)][],
) => {
  const queryClient = new QueryClient();
  const events: string[] = [];
  let since = Date.now();
  const unsubscribes = views.map(([queryKey, name, latency]) => {
    let sent = 0;
    return new QueryObserver(queryClient, {
      queryKey,
      queryFn: async () => {
        events.push(`${Date.now() - since} ${name} sent`);
        const ms = typeof latency === "number" ? latency : latency(sent++);
        await new Promise((resolve) => {
          if (ms !== NEVER) {
            setTimeout(resolve, ms);
          }
        });
        events.push(`${Date.now() - since} ${name} answered`);
        return null;
      },
      staleTime: Infinity,
    }).subscribe(() => undefined);
  });
  await vi.advanceTimersByTimeAsync(1_000);
  return {
    queryClient,
    events,
    start: () => {
      since = Date.now();
      events.length = 0;
    },
    stop: () => unsubscribes.forEach((unsubscribe) => unsubscribe()),
  };
};

// The chain and txs refreshes both read the pending list and rows.
const READ_BY_BOTH = [keys.pendingTxs, keys.pendingTxsByHash(TX)].map((view) =>
  JSON.stringify(view),
);

describe("createFrameHandler", () => {
  it("fetches each query once per kind of frame for a block frame, the tips frame that follows it and the txs and stats frames between", async () => {
    const views = [...CHAIN_VIEWS, ...TXS_VIEWS, ...STATS_VIEWS];
    const { queryClient, fetchesOf, stop } = await watch(views);
    const onFrame = createFrameHandler(queryClient);
    const times = (view: readonly unknown[], n: number) =>
      READ_BY_BOTH.includes(JSON.stringify(view)) ? n + 1 : n;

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
      once: views.map((view) => times(view, 1)),
      again: CHAIN_VIEWS.map((view) => times(view, 2)),
    });
  });

  it("reads a tx's effect before its pending and dropped rows, and starts a block's refresh only once the one before it has answered", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.pendingTxsByHash(TX), "pending", 20],
      [keys.droppedTxByHash(TX), "dropped", 20],
      [keys.txEffectByHash(TX), "effect", 400],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(300);
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(1_500);
    stop();

    expect(events).toEqual([
      "250 effect sent",
      "650 effect answered",
      "650 pending sent",
      "670 pending answered",
      "670 dropped sent",
      "690 dropped answered",
      "690 effect sent",
      "1090 effect answered",
      "1090 pending sent",
      "1110 pending answered",
      "1110 dropped sent",
      "1130 dropped answered",
    ]);
  });

  it("refreshes the pending list on a txs frame without waiting for a slow block read", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.latestTableBlocks, "blocks", 700],
      [keys.pendingTxs, "pending list", 20],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(50);
    onFrame(JSON.stringify({ txs: [{ txHash: TX }] }));
    await vi.advanceTimersByTimeAsync(1_500);
    stop();

    expect(events).toEqual([
      "250 blocks sent",
      "250 pending list sent",
      "270 pending list answered",
      "300 pending list sent",
      "320 pending list answered",
      "950 blocks answered",
    ]);
  });

  it("starts the next block's refresh REFRESH_WAIT_MS after one whose read never answers, and a read that never answers holds back no other query", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.latestTableBlocks, "blocks", (call) => (call ? NEVER : 20)],
      [keys.reorgs, "reorgs", 20],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(1_000);
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS + 1_000);
    stop();

    const next = 250 + REFRESH_WAIT_MS;
    expect(events).toEqual([
      "250 blocks sent",
      "250 reorgs sent",
      "270 reorgs answered",
      `${next} blocks sent`,
      `${next} reorgs sent`,
      `${next + 20} reorgs answered`,
    ]);
  });

  it("keeps a refresh that outlasted its wait, and settles once the next one sends its read again, from starting a third beside the next", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [
        keys.latestTableBlocks,
        "blocks",
        (call) => [20, NEVER, 2_000][call] ?? 20,
      ],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(1_000);
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS);
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(3_000);
    stop();

    const next = 250 + REFRESH_WAIT_MS;
    expect(events).toEqual([
      "250 blocks sent",
      `${next} blocks sent`,
      `${next + 2_000} blocks answered`,
      `${next + 2_000} blocks sent`,
      `${next + 2_020} blocks answered`,
    ]);
  });

  it("waits for a slow read when no newer refresh is waiting, and reads the tx's rows after it", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.txEffectByHash(TX), "effect", 20],
      [keys.pendingTxsByHash(TX), "pending", (call) => (call ? 12_000 : 20)],
      [keys.droppedTxByHash(TX), "dropped", 20],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ l2Tips: {} }));
    await vi.advanceTimersByTimeAsync(13_000);
    stop();

    expect(events).toEqual([
      "250 effect sent",
      "270 effect answered",
      "270 pending sent",
      "12270 pending answered",
      "12270 dropped sent",
      "12290 dropped answered",
    ]);
  });

  it("leaves a tx's pending and dropped rows to the next refresh while its effect read is still out", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.txEffectByHash(TX), "effect", (call) => (call === 1 ? NEVER : 20)],
      [keys.pendingTxsByHash(TX), "pending", 20],
      [keys.droppedTxByHash(TX), "dropped", 20],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS + 1_000);
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(1_000);
    stop();

    const next = REFRESH_WAIT_MS + 1_250;
    expect(events).toEqual([
      "250 effect sent",
      `${next} effect sent`,
      `${next + 20} effect answered`,
      `${next + 20} pending sent`,
      `${next + 40} pending answered`,
      `${next + 40} dropped sent`,
      `${next + 60} dropped answered`,
    ]);
  });

  it("holds back only its own tx's lookups behind a read that never answers, not another tx's or the pending list", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.txEffectByHash(TX), "effect", (call) => (call ? NEVER : 20)],
      [keys.pendingTxsByHash(TX), "pending", 20],
      [keys.pendingTxsByHash(OTHER_TX), "other pending", 20],
      [keys.pendingTxs, "pending list", 20],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(1_000);
    stop();

    expect(events).toEqual([
      "250 effect sent",
      "250 other pending sent",
      "250 pending list sent",
      "270 other pending answered",
      "270 pending list answered",
    ]);
  });

  it("leaves a tx's dropped row to the next refresh while its pending read is still out", async () => {
    const { queryClient, events, start, stop } = await watchTimed([
      [keys.txEffectByHash(TX), "effect", 20],
      [
        keys.pendingTxsByHash(TX),
        "pending",
        (call) => (call === 1 ? NEVER : 20),
      ],
      [keys.droppedTxByHash(TX), "dropped", 20],
    ]);
    const onFrame = createFrameHandler(queryClient);

    start();
    onFrame(JSON.stringify({ l2Tips: {} }));
    await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS + 1_000);
    onFrame(JSON.stringify({ l2Tips: {} }));
    await vi.advanceTimersByTimeAsync(1_000);
    stop();

    const next = REFRESH_WAIT_MS + 1_250;
    expect(events).toEqual([
      "250 effect sent",
      "270 effect answered",
      "270 pending sent",
      `${next} effect sent`,
      `${next + 20} effect answered`,
      `${next + 20} pending sent`,
      `${next + 40} pending answered`,
      `${next + 40} dropped sent`,
      `${next + 60} dropped answered`,
    ]);
  });

  it("fetches each query once for a block frame and its tips frame after a frame that asks for nothing", async () => {
    const { queryClient, fetchesOf, stop } = await watch(CHAIN_VIEWS);
    const onFrame = createFrameHandler(queryClient);

    onFrame("{}");
    await vi.advanceTimersByTimeAsync(240);
    onFrame(JSON.stringify({ block: {} }));
    await vi.advanceTimersByTimeAsync(50);
    onFrame(JSON.stringify({ l2Tips: {} }));
    await vi.advanceTimersByTimeAsync(FRAME_MERGE_MS);
    const fetched = CHAIN_VIEWS.map(fetchesOf);
    stop();

    expect(fetched).toEqual(CHAIN_VIEWS.map(() => 1));
  });

  it.each(["null", "[]", "{}", JSON.stringify({ topic: 7 }), "not json"])(
    "asks for no refresh, and does not throw, on the frame %s",
    (raw) => {
      expect(readFrame(raw)).toBeUndefined();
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
