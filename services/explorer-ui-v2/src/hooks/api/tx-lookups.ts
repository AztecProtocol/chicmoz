import {
  type ChicmozL2DroppedTx,
  type ChicmozL2PendingTx,
  type ChicmozL2TxEffectDeluxe,
} from "@chicmoz-pkg/types";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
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
  const effectQuery = useGetTxEffectByHash(hash, pendingShown);
  const effect = effectQuery.data;
  const onChain = !!effect && !effect.isOrphaned;
  // An effect cached from an earlier visit may have been orphaned since, so
  // the other two lookups run until a read in this visit finds it on the
  // chain. A failed read neither confirms it nor takes that back; only a
  // successful read does.
  const visit = useRef({ hash, confirmed: false });
  if (visit.current.hash !== hash) {
    visit.current = { hash, confirmed: false };
  }
  if (effectQuery.isFetchedAfterMount && effectQuery.isSuccess) {
    visit.current.confirmed = onChain;
  }
  const mined = onChain && visit.current.confirmed;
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

  // A pending row goes when the tx is mined or dropped, possibly after this
  // refresh read the effect: ask for both now, not on the next block.
  const pendingRowOf = useRef<string>();
  useEffect(() => {
    const gone = pendingRowOf.current === hash && pending === null;
    pendingRowOf.current = pending ? hash : undefined;
    if (!gone || mined) {
      return;
    }
    void queryClient.refetchQueries({
      queryKey: queryKeyGenerator.txEffectByHash(hash),
      exact: true,
    });
    // A refresh that read the pending miss reads the dropped row next.
    void queryClient.refetchQueries(
      { queryKey: queryKeyGenerator.droppedTxByHash(hash), exact: true },
      { cancelRefetch: false },
    );
  }, [pending, mined, hash, queryClient]);

  return mined
    ? { effect, pending: null, dropped: null }
    : { effect, pending, dropped };
};
