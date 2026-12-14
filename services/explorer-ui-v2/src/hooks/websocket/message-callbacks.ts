import {
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { queryKeyGenerator, statsKey } from "~/hooks/api";

const prefixOf = (queryKey: readonly unknown[]) => queryKey.slice(0, 1);

// Refreshed on a block or tips frame. Either can follow a prune, which changes
// the reorg lists and any block, checkpoint, epoch, tx or contract instance
// already shown: the detail and page queries go by prefix, whatever they name.
const CHAIN_QUERIES = [
  queryKeyGenerator.latestBlock,
  queryKeyGenerator.latestTableBlocks,
  queryKeyGenerator.blocksByNativeStatus,
  queryKeyGenerator.l2TipsHealth,
  queryKeyGenerator.reorgs,
  queryKeyGenerator.orphanedBlocks,
  prefixOf(queryKeyGenerator.paginatedTableBlocks(0, 0, undefined)),
  prefixOf(queryKeyGenerator.blockByHeight("")),
  prefixOf(queryKeyGenerator.checkpoint("")),
  prefixOf(queryKeyGenerator.checkpoints(undefined, 0)),
  prefixOf(queryKeyGenerator.epoch("")),
  prefixOf(queryKeyGenerator.epochs(undefined, 0)),
  prefixOf(queryKeyGenerator.txEffectsByBlockHeight(undefined)),
  prefixOf(queryKeyGenerator.txEffectByHash("")),
  prefixOf(queryKeyGenerator.pendingTxsByHash("")),
  prefixOf(queryKeyGenerator.droppedTxByHash("")),
  prefixOf(queryKeyGenerator.contractInstance("")),
  prefixOf(queryKeyGenerator.deployedContractInstances("")),
  queryKeyGenerator.latestContractInstances,
];

/** What a frame, or a burst of frames, asks to refresh. */
export type FrameUpdates = { chain: boolean; txs: boolean; stats: boolean };

/**
 * The websocket publisher sends compact payloads such as `{ block }` and
 * `{ txs }`. Older/alternate publishers may send a `{ topic }` envelope, so we
 * keep a case-insensitive topic fallback as well. `undefined` for a frame
 * that asks for no refresh, so it never opens a merge window.
 */
export const readFrame = (raw: string): FrameUpdates | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const frame = parsed as Record<string, unknown>;
  const topic =
    typeof frame.topic === "string" ? frame.topic.toLowerCase() : "";
  const updates = {
    chain:
      frame.block !== undefined ||
      frame.l2Tips !== undefined ||
      topic.includes("block") ||
      topic.includes("tips"),
    txs: frame.txs !== undefined || topic.includes("tx"),
    stats: topic.includes("stats"),
  };
  return updates.chain || updates.txs || updates.stats ? updates : undefined;
};

/**
 * How long one refresh waits, in all, for its reads; after that it sends the
 * rest without waiting. A read that never answers (a stalled connection)
 * would otherwise hold every later refresh of its kind, and the next refresh
 * replaces it.
 */
export const REFRESH_WAIT_MS = 10_000;

// A tx's lookups in the order a refresh reads them; the pending prefix also
// names the pending list, which has no hash and is no tx's lookup.
const EFFECT = queryKeyGenerator.txEffectByHash("")[0];
const PENDING = queryKeyGenerator.pendingTxsByHash("")[0];
const DROPPED = queryKeyGenerator.droppedTxByHash("")[0];
const isTxLookup = (query: Query, ...prefixes: unknown[]) =>
  prefixes.includes(query.queryKey[0]) && query.queryKey.length > 1;

const settledWithin = (work: Promise<unknown>, ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    void work.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * Marks stale every query the updates name and refetches the active ones, one
 * key after the other in the order listed, each query once. The order matters:
 * a tx's effect is refetched before its pending row and that before its
 * dropped row, so a tx that is mined or resubmitted never shows as not found
 * between them; a tx whose read is still out when the wait ends keeps its
 * later lookups for the next refresh.
 */
export const refreshFor = async (
  queryClient: QueryClient,
  { chain, txs, stats }: FrameUpdates,
  waitMs = REFRESH_WAIT_MS,
): Promise<void> => {
  const keys: QueryKey[] = [
    ...(chain ? CHAIN_QUERIES : []),
    ...(txs
      ? [queryKeyGenerator.latestTableTxEffects, queryKeyGenerator.pendingTxs]
      : []),
    ...(stats ? [[statsKey]] : []),
  ];
  const deadline = Date.now() + waitMs;
  const refreshed = new Set<Query>();
  const held = new Set<unknown>();
  for (const queryKey of keys) {
    const queries = queryClient
      .getQueryCache()
      .findAll({ queryKey })
      .filter(
        (query) =>
          !refreshed.has(query) &&
          !(isTxLookup(query, PENDING, DROPPED) && held.has(query.queryKey[1])),
      );
    queries.forEach((query) => refreshed.add(query));
    if (queries.length > 0) {
      await settledWithin(
        queryClient.invalidateQueries({
          predicate: (query) => queries.includes(query),
        }),
        deadline - Date.now(),
      );
      for (const query of queries) {
        if (
          isTxLookup(query, EFFECT, PENDING) &&
          query.state.fetchStatus !== "idle"
        ) {
          held.add(query.queryKey[1]);
        }
      }
    }
  }
};

/**
 * Within this long of a frame, later frames of its kind join its refresh. A
 * block frame and the tips frame it causes travel on separate topics and
 * arrive a moment apart; one refresh after both fetches each query once, and
 * every request still leaves after the frames it answers.
 */
export const FRAME_MERGE_MS = 250;

type Lane = { waiting: boolean; due: boolean; running: boolean };

/**
 * The websocket's message handler: refreshes once per burst of frames of a
 * kind. Each kind refreshes on its own, so a slow block read never holds back
 * the pending lists, and one refresh at a time: a second would cancel the
 * first's reads of any query that has an answer, not-found included, which
 * then settle out of order or, under steady frames, never.
 */
export const createFrameHandler = (
  queryClient: QueryClient,
  mergeMs = FRAME_MERGE_MS,
): ((raw: string) => void) => {
  const lanes: Record<keyof FrameUpdates, Lane> = {
    chain: { waiting: false, due: false, running: false },
    txs: { waiting: false, due: false, running: false },
    stats: { waiting: false, due: false, running: false },
  };
  const drain = (kind: keyof FrameUpdates): void => {
    const lane = lanes[kind];
    if (lane.running || !lane.due) {
      return;
    }
    lane.waiting = false;
    lane.due = false;
    lane.running = true;
    void refreshFor(queryClient, {
      chain: kind === "chain",
      txs: kind === "txs",
      stats: kind === "stats",
    })
      .catch((error: unknown) => {
        console.error("WS refresh error", error);
      })
      .finally(() => {
        lane.running = false;
        drain(kind);
      });
  };
  return (raw) => {
    const updates = readFrame(raw);
    if (!updates) {
      return;
    }
    for (const kind of ["chain", "txs", "stats"] as const) {
      const lane = lanes[kind];
      if (!updates[kind] || lane.waiting) {
        continue;
      }
      lane.waiting = true;
      setTimeout(() => {
        lane.due = true;
        drain(kind);
      }, mergeMs);
    }
  };
};
