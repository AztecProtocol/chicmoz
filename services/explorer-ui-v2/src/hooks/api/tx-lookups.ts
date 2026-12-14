import {
  type ChicmozL2DroppedTx,
  type ChicmozL2PendingTx,
  type ChicmozL2TxEffectDeluxe,
} from "@chicmoz-pkg/types";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useDroppedTxByHash } from "./dropped-tx";
import { usePendingTxsByHash } from "./tx";
import { useGetTxEffectByHash } from "./tx-effect";
import { queryKeyGenerator } from "./utils";

/** What the API holds for one tx hash; `undefined` until a lookup answers. */
export type TxLookups = {
  effect: ChicmozL2TxEffectDeluxe | null | undefined;
  pending: ChicmozL2PendingTx | null | undefined;
  dropped: ChicmozL2DroppedTx | null | undefined;
};

/**
 * The tx page's three lookups. A tx whose effect is in a block on the chain
 * has no pending or dropped row (mining deletes both, and neither is written
 * for a mined tx), so those two lookups stop until a reorg orphans the effect.
 */
export const useTxLookups = (hash: string): TxLookups => {
  const queryClient = useQueryClient();
  const pendingShown = !!queryClient.getQueryData(
    queryKeyGenerator.pendingTxsByHash(hash),
  );
  const effect = useGetTxEffectByHash(hash, pendingShown).data;
  const mined = !!effect && !effect.isOrphaned;
  const pending = usePendingTxsByHash(hash, !mined).data;
  const dropped = useDroppedTxByHash(hash, !mined).data;

  // After a reorg the two lookups start from nothing, so no answer from
  // before the tx was mined is shown as current.
  useEffect(() => {
    if (!mined) {
      return;
    }
    for (const queryKey of [
      queryKeyGenerator.pendingTxsByHash(hash),
      queryKeyGenerator.droppedTxByHash(hash),
    ]) {
      void queryClient.resetQueries({ queryKey, exact: true });
    }
  }, [mined, hash, queryClient]);

  return mined
    ? { effect, pending: null, dropped: null }
    : { effect, pending, dropped };
};
