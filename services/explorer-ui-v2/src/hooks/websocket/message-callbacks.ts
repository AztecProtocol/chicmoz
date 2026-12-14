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
 * keep a case-insensitive topic fallback as well. `undefined` for a frame that
 * is not a JSON object.
 */
export const readFrame = (raw: string): FrameUpdates | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const frame = parsed as Record<string, unknown>;
  const topic =
    typeof frame.topic === "string" ? frame.topic.toLowerCase() : "";
  return {
    chain:
      frame.block !== undefined ||
      frame.l2Tips !== undefined ||
      topic.includes("block") ||
      topic.includes("tips"),
    txs: frame.txs !== undefined || topic.includes("tx"),
    stats: topic.includes("stats"),
  };
};

const merge = (a: FrameUpdates, b: FrameUpdates): FrameUpdates => ({
  chain: a.chain || b.chain,
  txs: a.txs || b.txs,
  stats: a.stats || b.stats,
});

/**
 * Marks stale every query the updates name and refetches the active ones, one
 * key after the other in the order listed, each query once. The order matters:
 * a tx's effect is refetched before its pending and dropped rows, so a mined
 * tx never shows as not found between them.
 */
export const refreshFor = async (
  queryClient: QueryClient,
  { chain, txs, stats }: FrameUpdates,
): Promise<void> => {
  const keys: QueryKey[] = [
    ...(chain ? CHAIN_QUERIES : []),
    ...(txs
      ? [queryKeyGenerator.latestTableTxEffects, queryKeyGenerator.pendingTxs]
      : []),
    ...(stats ? [[statsKey]] : []),
  ];
  const refreshed = new Set<Query>();
  for (const queryKey of keys) {
    const queries = queryClient
      .getQueryCache()
      .findAll({ queryKey })
      .filter((query) => !refreshed.has(query));
    queries.forEach((query) => refreshed.add(query));
    if (queries.length > 0) {
      await queryClient.invalidateQueries({
        predicate: (query) => queries.includes(query),
      });
    }
  }
};

/**
 * Within this long of a frame, later frames join its refresh. A block frame
 * and the tips frame it causes travel on separate topics and arrive a moment
 * apart; one refresh after both fetches each query once, and every request
 * still leaves after the frames it answers.
 */
export const FRAME_MERGE_MS = 250;

/** The websocket's message handler: refreshes once per burst of frames. */
export const createFrameHandler = (
  queryClient: QueryClient,
  mergeMs = FRAME_MERGE_MS,
): ((raw: string) => void) => {
  let waiting: FrameUpdates | undefined;
  return (raw) => {
    const updates = readFrame(raw);
    if (!updates) {
      return;
    }
    if (waiting) {
      waiting = merge(waiting, updates);
      return;
    }
    waiting = updates;
    setTimeout(() => {
      const burst = waiting;
      waiting = undefined;
      if (burst) {
        void refreshFor(queryClient, burst);
      }
    }, mergeMs);
  };
};
