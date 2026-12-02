import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

/** How long a row stays new once drawn: its 1.4 s wash, or its static rail under reduced motion. */
export const ARRIVAL_MS = 1500;

// Ten windows of a ten-row list (five of a 20-row page): a key that leaves and
// comes back within them, as rows do when a reorg moves the list back, was
// seen; one forgotten by then reads as new.
export const SEEN_KEPT = 100;

export type ArrivalTracker = {
  /** Keys shown, newest first; undefined until the list is shown. */
  seen: readonly string[] | undefined;
  /** `answeredAt` of the last answer taken. */
  answeredAt: number;
  /** An answer has come since the list was shown, so later ones are live. */
  answered: boolean;
  /** The tab's hide count when an answer was last taken in a visible tab; -1 while one is owed. */
  hides: number;
};

export type ArrivalView = {
  /** Newest first. */
  keys: readonly string[];
  /** False off the list's live view (another page, sort or filter): everything resets. */
  enabled: boolean;
  /** When the list's source last answered (the query's `dataUpdatedAt`); 0 before any answer. */
  answeredAt: number;
  hidden: boolean;
  /** Times the tab has been hidden. */
  hides: number;
};

export type ArrivalBatch = {
  keys: readonly string[];
  /** When the batch leaves; unset until it is drawn. */
  until?: number;
};

export type Arrivals = {
  tracker: ArrivalTracker;
  batches: readonly ArrivalBatch[];
};

export const NO_ARRIVALS: Arrivals = {
  tracker: { seen: undefined, answeredAt: 0, answered: false, hides: 0 },
  batches: [],
};

const remember = (
  seen: readonly string[],
  keys: readonly string[],
): readonly string[] => [...new Set([...keys, ...seen])].slice(0, SEEN_KEPT);

/**
 * Takes what the list shows now. Rows are new when an answer brings them in
 * above every row already seen, in a visible tab, after the list's first
 * answer since it was shown and after the first answer since the tab was
 * last hidden; both of those catch up silently. A row that enters below a
 * seen row fills the window (a rollback, or a lower block indexed late), and
 * a window that shares no row with those seen marks nothing.
 */
export const takeView = (arrivals: Arrivals, view: ArrivalView): Arrivals => {
  if (!view.enabled) {
    return NO_ARRIVALS;
  }
  const { tracker, batches } = arrivals;
  if (tracker.seen === undefined) {
    return {
      tracker: {
        seen: view.keys.slice(0, SEEN_KEPT),
        answeredAt: view.answeredAt,
        answered: false,
        hides: view.hidden ? -1 : view.hides,
      },
      batches,
    };
  }
  const seen = remember(tracker.seen, view.keys);
  if (view.answeredAt === tracker.answeredAt) {
    return { tracker: { ...tracker, seen }, batches };
  }
  const catchingUp =
    !tracker.answered || view.hidden || view.hides !== tracker.hides;
  const known = new Set(tracker.seen);
  const firstKnown = view.keys.findIndex((key) => known.has(key));
  // With no row in common, keys cannot tell a burst from a rollback, so only
  // rows coming into a list that never had any count as arrived.
  const above =
    firstKnown !== -1
      ? view.keys.slice(0, firstKnown)
      : known.size === 0
        ? view.keys
        : [];
  return {
    tracker: {
      seen,
      answeredAt: view.answeredAt,
      answered: true,
      hides: view.hidden ? tracker.hides : view.hides,
    },
    batches:
      catchingUp || above.length === 0
        ? batches
        : [...batches, { keys: above }],
  };
};

/** Starts the clock of every batch not yet drawn; the same array when there is none. */
export const drawBatches = (
  batches: readonly ArrivalBatch[],
  now: number,
): readonly ArrivalBatch[] =>
  batches.some((batch) => batch.until === undefined)
    ? batches.map((batch) =>
        batch.until === undefined ? { ...batch, until: now + ARRIVAL_MS } : batch,
      )
    : batches;

/** Drops every drawn batch whose time is up at `now`. */
export const expireBatches = (
  batches: readonly ArrivalBatch[],
  now: number,
): readonly ArrivalBatch[] => {
  const left = batches.filter(
    (batch) => batch.until === undefined || batch.until > now,
  );
  return left.length === batches.length ? batches : left;
};

/** When the next drawn batch leaves; undefined when none is drawn. */
export const nextExpiry = (
  batches: readonly ArrivalBatch[],
): number | undefined => {
  const times = batches.flatMap((batch) =>
    batch.until === undefined ? [] : [batch.until],
  );
  return times.length > 0 ? Math.min(...times) : undefined;
};

export const arrivedKeys = (
  batches: readonly ArrivalBatch[],
): ReadonlySet<string> => new Set(batches.flatMap((batch) => batch.keys));

type Tab = { hidden: boolean; hides: number };
const VISIBLE: Tab = { hidden: false, hides: 0 };
let tab = VISIBLE;

/**
 * The tab as it is now, not as last rendered: a query answer renders ahead
 * of a state update queued by the visibility event, so it must read the
 * document itself. A hide counts when first read or heard, whichever is first.
 */
const readTab = (): Tab => {
  if (typeof document === "undefined") {
    return VISIBLE;
  }
  if (document.hidden !== tab.hidden) {
    tab = {
      hidden: document.hidden,
      hides: document.hidden ? tab.hides + 1 : tab.hides,
    };
  }
  return tab;
};

const subscribeTab = (onChange: () => void) => {
  const onVisibility = () => {
    readTab();
    onChange();
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => document.removeEventListener("visibilitychange", onVisibility);
};

/**
 * The keys of a live, newest-first list that just arrived (see `takeView`),
 * each kept for ARRIVAL_MS after it is drawn, whatever else re-renders, and
 * dropped with the list when it leaves its live view or unmounts.
 * `answeredAt` is the query's `dataUpdatedAt`, which moves on every answer,
 * even one that changes no row.
 */
export const useArrivedKeys = (
  keys: readonly string[],
  { enabled = true, answeredAt }: { enabled?: boolean; answeredAt: number },
): ReadonlySet<string> => {
  const tab = useSyncExternalStore(subscribeTab, readTab, () => VISIBLE);
  const [state, setState] = useState({ arrivals: NO_ARRIVALS, input: "" });

  let { arrivals } = state;
  const input = `${enabled}|${answeredAt}|${keys.join(" ")}`;
  if (input !== state.input) {
    const view = {
      keys,
      enabled,
      answeredAt,
      hidden: tab.hidden,
      hides: tab.hides,
    };
    arrivals = takeView(state.arrivals, view);
    // An updater, so an expiry queued behind this render is not overwritten.
    setState((prev) =>
      prev.input === input
        ? prev
        : { arrivals: takeView(prev.arrivals, view), input },
    );
  }

  // Deadlines are absolute, so re-running this (a new batch, Strict Mode)
  // never moves one.
  const committed = state.arrivals.batches;
  useEffect(() => {
    const update = (
      next: (batches: readonly ArrivalBatch[]) => readonly ArrivalBatch[],
    ) =>
      setState((prev) => {
        const batches = next(prev.arrivals.batches);
        return batches === prev.arrivals.batches
          ? prev
          : { ...prev, arrivals: { ...prev.arrivals, batches } };
      });
    const now = Date.now();
    if (drawBatches(committed, now) !== committed) {
      update((batches) => drawBatches(batches, now));
      return;
    }
    const due = nextExpiry(committed);
    if (due === undefined) {
      return;
    }
    // A timer can fire late (a busy or throttled tab): expire by the clock
    // then, so whatever fell due meanwhile goes too.
    const timer = setTimeout(
      () =>
        update((batches) => expireBatches(batches, Math.max(due, Date.now()))),
      Math.max(0, due - now),
    );
    return () => clearTimeout(timer);
  }, [committed]);

  const shown = arrivals.batches;
  return useMemo(() => arrivedKeys(shown), [shown]);
};
