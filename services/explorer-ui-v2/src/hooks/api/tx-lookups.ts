import {
  type ChicmozL2DroppedTx,
  type ChicmozL2PendingTx,
  type ChicmozL2TxEffectDeluxe,
} from "@chicmoz-pkg/types";
import {
  type QueryKey,
  type UseQueryResult,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { droppedTxByHashQuery } from "./dropped-tx";
import { pendingTxByHashQuery } from "./tx";
import { txEffectByHashQuery } from "./tx-effect";
import { type ReadAnswer, nextRead, queryKeyGenerator } from "./utils";

/**
 * How long the page waits for a tx's effect alone before asking for its
 * pending and dropped rows too, so a first read that stalls does not hold
 * the page.
 */
export const EFFECT_WAIT_MS = 5_000;

/**
 * How long the page shows its loading line, while nothing is found and a
 * lookup has not answered, before offering a retry instead.
 */
export const STATUS_WAIT_MS = 10_000;

export type TxStatus = "mined" | "dropped" | "pending" | "orphaned";

/** What the API holds for one tx hash; `undefined` until a lookup answers. */
export type TxView = {
  effect: ChicmozL2TxEffectDeluxe | null | undefined;
  pending: ChicmozL2PendingTx | null | undefined;
  dropped: ChicmozL2DroppedTx | null | undefined;
};

/**
 * Only a block on the chain mines a tx (an orphaned block's effect is
 * history), and a drop outranks a pending row the API may still serve from
 * its cache. `undefined` when no lookup has found the tx.
 */
export const txStatus = ({
  effect,
  pending,
  dropped,
}: TxView): TxStatus | undefined =>
  effect && !effect.isOrphaned
    ? "mined"
    : dropped
      ? "dropped"
      : pending
        ? "pending"
        : effect
          ? "orphaned"
          : undefined;

type Lookup = keyof TxView;
const LOOKUPS: readonly Lookup[] = ["effect", "pending", "dropped"];

export type TxAnswers = {
  effect?: ReadAnswer<ChicmozL2TxEffectDeluxe | null>;
  pending?: ReadAnswer<ChicmozL2PendingTx | null>;
  dropped?: ReadAnswer<ChicmozL2DroppedTx | null>;
};

/** What the page shows; for a found tx, the read of the answer that found it. */
export type Shown = { view: TxView; status?: TxStatus; foundBy?: number };

/** A shown row that went, kept until the other lookups answer reads after `since`. */
export type Hold = { since: number; reread: Set<Lookup> };

/** The lookup whose row a found status rests on. */
const ROW_OF = {
  mined: "effect",
  dropped: "dropped",
  pending: "pending",
} as const satisfies Record<Exclude<TxStatus, "orphaned">, Lookup>;

/**
 * What the page shows next. Answers land one by one, so when the row behind
 * the shown status goes (the API found no pending or dropped row, or the
 * effect is off the chain), the other lookups' answers may predate the change
 * that removed it, and a status from them, "tx not found" above all, is one
 * no read supports. The shown row stays until another row is found by a read
 * after the one that found it, or every other lookup has answered a read
 * started after the row went; `waiting` names the lookups still owed one.
 * Nothing is shown until enough has answered to say what the tx is.
 */
export const nextShown = (
  shown: Shown | undefined,
  hold: Hold | undefined,
  answers: TxAnswers,
  rowsOn: boolean,
  takeRead: () => number = nextRead,
): { shown?: Shown; hold?: Hold; waiting: Lookup[] } => {
  const effect = answers.effect?.value;
  const onChain = !!effect && !effect.isOrphaned;
  // Off while the effect is on the chain (the API holds no row for a mined
  // tx); unknown while they wait for the effect.
  const row = <T>(answer?: ReadAnswer<T | null>) =>
    rowsOn ? answer?.value : onChain ? null : undefined;
  const view: TxView = {
    effect,
    pending: row(answers.pending),
    dropped: row(answers.dropped),
  };
  const status = txStatus(view);
  const found = status && status !== "orphaned" ? status : undefined;
  const latest: Shown = {
    view,
    status,
    foundBy: found && answers[ROW_OF[found]]?.read,
  };
  const before =
    shown?.status && shown.status !== "orphaned" ? shown.status : undefined;
  const gone =
    before && (before === "mined" ? !onChain : !view[ROW_OF[before]] && rowsOn);
  if (shown && before && gone) {
    if (
      latest.foundBy !== undefined &&
      shown.foundBy !== undefined &&
      latest.foundBy > shown.foundBy
    ) {
      return { shown: latest, waiting: [] };
    }
    const since = hold?.since ?? takeRead();
    const waiting = LOOKUPS.filter(
      (lookup) =>
        lookup !== ROW_OF[before] &&
        (lookup === "effect" || rowsOn) &&
        !((answers[lookup]?.read ?? 0) > since),
    );
    return waiting.length === 0
      ? { shown: latest, waiting }
      : {
          shown,
          hold: { since, reread: hold?.reread ?? new Set() },
          waiting,
        };
  }
  // A pending row waits for the dropped lookup, which can outrank it.
  const known =
    found === "mined" ||
    found === "dropped" ||
    (found === "pending" && view.dropped !== undefined) ||
    (view.effect !== undefined &&
      view.pending !== undefined &&
      view.dropped !== undefined);
  return { shown: known ? latest : shown, waiting: [] };
};

/** The answer this visit can use: a cached not-found counts once read again. */
const answerOf = <T>(
  query: UseQueryResult<ReadAnswer<T | null>>,
): ReadAnswer<T | null> | undefined =>
  query.data === undefined ||
  (query.data.value === null && query.isFetching && !query.isFetchedAfterMount)
    ? undefined
    : query.data;

export type TxLookups = TxView & {
  status?: TxStatus;
  /** Nothing to show yet. */
  loading: boolean;
  /** Nothing to show, and a lookup failed or the wait ran out. */
  failed: boolean;
  /** Nothing to show yet, after a retry. */
  retrying: boolean;
  retry: () => void;
};

/**
 * The tx page's lookups. The effect is asked first: a mined tx (most pages)
 * needs nothing else, and the API holds no pending or dropped row for it.
 * Those two are asked once the effect answers off the chain, or has no
 * answer after a failed attempt or `EFFECT_WAIT_MS`, and stop again while it
 * answers on the chain.
 */
export const useTxLookups = (hash: string): TxLookups => {
  const queryClient = useQueryClient();
  const keyOf: Record<Lookup, QueryKey> = {
    effect: queryKeyGenerator.txEffectByHash(hash),
    pending: queryKeyGenerator.pendingTxsByHash(hash),
    dropped: queryKeyGenerator.droppedTxByHash(hash),
  };
  // The effect polls faster while a pending row is cached, to find a tx
  // mined by a catch-up block, which sends no frame.
  const pendingShown = !!queryClient.getQueryData<
    ReadAnswer<ChicmozL2PendingTx | null>
  >(keyOf.pending)?.value;
  const effectQuery = useQuery(txEffectByHashQuery(hash, pendingShown));
  const effectAnswer = answerOf(effectQuery);
  const onChain = !!effectAnswer?.value && !effectAnswer.value.isOrphaned;

  const [effectLate, setEffectLate] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setEffectLate(hash), EFFECT_WAIT_MS);
    return () => clearTimeout(timer);
  }, [hash]);
  // Each retry is a new attempt, with its own wait.
  const [retried, setRetried] = useState({ hash, count: 0 });
  const retries = retried.hash === hash ? retried.count : 0;
  const attempt = `${retries}:${hash}`;
  const [statusLate, setStatusLate] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setStatusLate(attempt), STATUS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [attempt]);

  const rowsOn =
    !!hash &&
    (effectAnswer
      ? !onChain
      : effectQuery.isError ||
        effectQuery.failureCount > 0 ||
        effectLate === hash);
  const pendingQuery = useQuery({
    ...pendingTxByHashQuery(hash),
    enabled: rowsOn,
  });
  const droppedQuery = useQuery({
    ...droppedTxByHashQuery(hash),
    enabled: rowsOn,
  });
  const queries = {
    effect: effectQuery,
    pending: pendingQuery,
    dropped: droppedQuery,
  };
  const answers: TxAnswers = {
    effect: effectAnswer,
    pending: answerOf(pendingQuery),
    dropped: answerOf(droppedQuery),
  };

  const state = useRef<{ hash: string; shown?: Shown; hold?: Hold }>({
    hash,
  });
  if (state.current.hash !== hash) {
    state.current = { hash };
  }
  const next = nextShown(
    state.current.shown,
    state.current.hold,
    answers,
    rowsOn,
  );
  state.current.shown = next.shown;
  state.current.hold = next.hold;

  // A held lookup that last answered before the row went, and is not
  // reading now, is read once more; later reads come from the refresh.
  useEffect(() => {
    const hold = state.current.hold;
    for (const lookup of next.waiting) {
      const query = queries[lookup];
      if (
        !hold ||
        hold.reread.has(lookup) ||
        query.isFetching ||
        answers[lookup] === undefined
      ) {
        continue;
      }
      hold.reread.add(lookup);
      void queryClient.refetchQueries(
        { queryKey: keyOf[lookup], exact: true },
        { cancelRefetch: false },
      );
    }
  });

  // After a reorg the two lookups start from nothing, so no answer from
  // before the tx was mined is shown as current.
  useEffect(() => {
    if (!onChain) {
      return;
    }
    for (const queryKey of [
      queryKeyGenerator.pendingTxsByHash(hash),
      queryKeyGenerator.droppedTxByHash(hash),
    ]) {
      void queryClient.resetQueries({ queryKey, exact: true });
    }
  }, [onChain, hash, queryClient]);

  // A pending row found after a not-found means a resubmission, which
  // deletes the dropped row; a drop still shown is read again, once.
  const shownStatus = next.shown?.status;
  const pendingRead = answers.pending?.read;
  const pendingFound =
    answers.pending && rowsOn ? answers.pending.value !== null : undefined;
  const lastPending = useRef<{ hash: string; found?: boolean }>({ hash });
  useEffect(() => {
    const was =
      lastPending.current.hash === hash ? lastPending.current.found : undefined;
    lastPending.current = { hash, found: pendingFound };
    if (was === false && pendingFound === true && shownStatus === "dropped") {
      void queryClient.refetchQueries(
        { queryKey: queryKeyGenerator.droppedTxByHash(hash), exact: true },
        { cancelRefetch: false },
      );
    }
  }, [pendingRead, pendingFound, shownStatus, hash, queryClient]);

  const fetching = LOOKUPS.some(
    (lookup) => queries[lookup].isFetching && (lookup === "effect" || rowsOn),
  );
  const brokeWithNoAnswer = LOOKUPS.some(
    (lookup) =>
      queries[lookup].isError &&
      answers[lookup] === undefined &&
      (lookup === "effect" || rowsOn),
  );
  const failed =
    !next.shown && (statusLate === attempt || (brokeWithNoAnswer && !fetching));
  const retrying = !next.shown && !failed && retries > 0;
  const retry = () => {
    setRetried({ hash, count: retries + 1 });
    for (const queryKey of Object.values(keyOf)) {
      // A first read that never answered has no data, so a refetch would
      // join it rather than send a new one.
      void queryClient
        .cancelQueries({ queryKey, exact: true })
        .then(() => queryClient.refetchQueries({ queryKey, exact: true }));
    }
  };
  return {
    ...(next.shown?.view ?? {
      effect: undefined,
      pending: undefined,
      dropped: undefined,
    }),
    status: shownStatus,
    loading: !next.shown && !failed && !retrying,
    failed,
    retrying,
    retry,
  };
};
