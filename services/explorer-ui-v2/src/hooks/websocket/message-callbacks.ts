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
  prefixOf(queryKeyGenerator.contractInstance("")),
  prefixOf(queryKeyGenerator.deployedContractInstances("")),
  queryKeyGenerator.latestContractInstances,
];

// Also refreshed on a block or tips frame, each tx's one after the other: its
// effect before its pending row and that before its dropped row, so a tx that
// is mined or resubmitted never shows as not found between them. The second
// also matches the pending list, which names no tx and waits for nothing.
const TX_LOOKUPS = [
  prefixOf(queryKeyGenerator.txEffectByHash("")),
  prefixOf(queryKeyGenerator.pendingTxsByHash("")),
  prefixOf(queryKeyGenerator.droppedTxByHash("")),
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
 * Marks stale every query the updates name and refetches the active ones, each
 * query once: each tx's lookups one after the other (see TX_LOOKUPS), every
 * other query at once beside them, so a read that never answers holds back
 * only its tx's lookups after it. Those stop before their next step once
 * `current` answers false.
 */
export const refreshFor = async (
  queryClient: QueryClient,
  { chain, txs, stats }: FrameUpdates,
  current: () => boolean = () => true,
): Promise<void> => {
  const refreshed = new Set<Query>();
  const take = (queryKey: QueryKey) => {
    const queries = queryClient
      .getQueryCache()
      .findAll({ queryKey })
      .filter((query) => !refreshed.has(query));
    queries.forEach((query) => refreshed.add(query));
    return queries;
  };
  const refetch = async (queries: Query[]) => {
    if (queries.length > 0) {
      await queryClient.invalidateQueries({
        predicate: (query) => queries.includes(query),
      });
    }
  };
  const lookups = (chain ? TX_LOOKUPS : []).map(take);
  const hashOf = (query: Query) => query.queryKey[1];
  const inOrder = async (hash: unknown) => {
    for (const queries of lookups) {
      if (!current()) {
        return;
      }
      await refetch(queries.filter((query) => hashOf(query) === hash));
    }
  };
  const others = [
    ...(chain ? CHAIN_QUERIES : []),
    ...(txs
      ? [queryKeyGenerator.latestTableTxEffects, queryKeyGenerator.pendingTxs]
      : []),
    ...(stats ? [[statsKey]] : []),
  ].flatMap(take);
  const hashes = new Set(lookups.flat().map(hashOf));
  await Promise.all([refetch(others), ...[...hashes].map(inOrder)]);
};

/**
 * How long a kind's next refresh waits for the one running. Past it, the
 * next starts and the running one stops before its next tx lookup: a read
 * that never answers (a stalled connection; the client sets no timeout) would
 * otherwise hold every later refresh of its kind, and the next refresh sends
 * it again. A slow read with no newer refresh waiting is still waited for.
 */
export const REFRESH_WAIT_MS = 10_000;

/**
 * Within this long of a frame, later frames of its kind join its refresh. A
 * block frame and the tips frame it causes travel on separate topics and
 * arrive a moment apart; one refresh after both fetches each query once, and
 * every request still leaves after the frames it answers.
 */
export const FRAME_MERGE_MS = 250;

type Lane = {
  waiting: boolean;
  due: boolean;
  running: boolean;
  /** The latest refresh started; an older one stops before its next tx lookup. */
  pass: number;
};

/**
 * The websocket's message handler: refreshes once per burst of frames of a
 * kind. Each kind refreshes on its own, so a slow block read never holds back
 * the pending lists, and one refresh at a time: a second would cancel the
 * first's reads of any query that has an answer, not-found included, which
 * then settle out of order or, under steady frames, never. A refresh still
 * running after `waitMs` lets the next one start (see REFRESH_WAIT_MS).
 */
export const createFrameHandler = (
  queryClient: QueryClient,
  mergeMs = FRAME_MERGE_MS,
  waitMs = REFRESH_WAIT_MS,
): ((raw: string) => void) => {
  const newLane = (): Lane => ({
    waiting: false,
    due: false,
    running: false,
    pass: 0,
  });
  const lanes: Record<keyof FrameUpdates, Lane> = {
    chain: newLane(),
    txs: newLane(),
    stats: newLane(),
  };
  const drain = (kind: keyof FrameUpdates): void => {
    const lane = lanes[kind];
    if (lane.running || !lane.due) {
      return;
    }
    lane.waiting = false;
    lane.due = false;
    lane.running = true;
    const pass = ++lane.pass;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        lane.running = false;
        drain(kind);
      }
    };
    const wait = setTimeout(release, waitMs);
    void refreshFor(
      queryClient,
      {
        chain: kind === "chain",
        txs: kind === "txs",
        stats: kind === "stats",
      },
      () => lane.pass === pass,
    )
      .catch((error: unknown) => {
        console.error("WS refresh error", error);
      })
      .finally(() => {
        clearTimeout(wait);
        release();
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
