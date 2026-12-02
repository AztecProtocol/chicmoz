import { useEffect, useRef, useState } from "react";

/** How long a key stays new: the row's 1.4 s wash, or its static rail under reduced motion. */
export const ARRIVAL_MS = 1500;

// Ten windows of a ten-row list (five of a 20-row page): a key that leaves and
// comes back within them, as rows do when a reorg moves the list back, was
// seen; one forgotten by then reads as new.
export const SEEN_KEPT = 100;

export type ArrivalTracker = {
  /** Keys held, newest first; undefined until the list first has rows. */
  seen: readonly string[] | undefined;
  /** The keys last processed, joined. */
  last: string;
  /** A list was taken while its source was not fetching, so later lists are live. */
  settled: boolean;
  /** The tab hides counted when the list last changed in a visible tab. */
  hides: number;
};

export type ArrivalView = {
  keys: readonly string[];
  /** False off the list's live view (another page, sort or filter): the tracker resets. */
  enabled: boolean;
  /** The source is fetching, so the rows may be a cached answer about to catch up. */
  fetching: boolean;
  hidden: boolean;
  /** Times the tab has been hidden, counting a tab that started hidden. */
  hides: number;
};

export const UNSEEDED: ArrivalTracker = {
  seen: undefined,
  last: "",
  settled: false,
  hides: 0,
};

/**
 * The keys of `view` that arrived while someone watched the list. Silent for
 * the first rows (a cold load, or a cached list on back-navigation, with the
 * refetch that catches it up), for a list that changed while the tab was
 * hidden or first changed after it came back, and when every row is new.
 */
export const arrivalsOf = (
  tracker: ArrivalTracker,
  view: ArrivalView,
): { tracker: ArrivalTracker; arrived: readonly string[] } => {
  if (!view.enabled) {
    return { tracker: UNSEEDED, arrived: [] };
  }
  if (view.keys.length === 0) {
    return { tracker, arrived: [] };
  }
  const signature = view.keys.join(" ");
  const changed = signature !== tracker.last;
  const seen = new Set(tracker.seen);
  const fresh = changed ? view.keys.filter((key) => !seen.has(key)) : [];
  const quiet =
    tracker.seen === undefined ||
    !tracker.settled ||
    view.hidden ||
    view.hides !== tracker.hides ||
    fresh.length === view.keys.length;
  return {
    tracker: {
      seen: changed
        ? [...new Set([...view.keys, ...(tracker.seen ?? [])])].slice(
            0,
            SEEN_KEPT,
          )
        : tracker.seen,
      last: signature,
      settled: tracker.settled || !view.fetching,
      hides: changed && !view.hidden ? view.hides : tracker.hides,
    },
    arrived: quiet ? [] : fresh,
  };
};

const useTabHides = (): { hidden: boolean; hides: number } => {
  const [tab, setTab] = useState(() => {
    const hidden = typeof document !== "undefined" && document.hidden;
    return { hidden, hides: hidden ? 1 : 0 };
  });
  useEffect(() => {
    const onChange = () =>
      setTab((prev) =>
        document.hidden
          ? { hidden: true, hides: prev.hides + 1 }
          : { hidden: false, hides: prev.hides },
      );
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return tab;
};

type State = {
  tracker: ArrivalTracker;
  /** The inputs `tracker` last saw. */
  input: string;
  arrived: ReadonlySet<string>;
  /** The latest arrivals, which leave `arrived` together after ARRIVAL_MS. */
  batch: readonly string[];
};

const NONE: ReadonlySet<string> = new Set();

/**
 * The keys of a live list that just arrived, each kept for ARRIVAL_MS
 * whatever else re-renders the list; see `arrivalsOf` for when it stays silent.
 */
export const useArrivedKeys = (
  keys: readonly string[],
  {
    enabled = true,
    fetching = false,
  }: { enabled?: boolean; fetching?: boolean } = {},
): ReadonlySet<string> => {
  const tab = useTabHides();
  const [state, setState] = useState<State>({
    tracker: UNSEEDED,
    input: "",
    arrived: NONE,
    batch: [],
  });

  let current = state;
  const input = `${enabled}|${fetching}|${keys.join(" ")}`;
  if (input !== state.input) {
    const { tracker, arrived } = arrivalsOf(state.tracker, {
      keys,
      enabled,
      fetching,
      hidden: tab.hidden,
      hides: tab.hides,
    });
    current = {
      tracker,
      input,
      arrived: !enabled
        ? NONE
        : arrived.length > 0
          ? new Set([...state.arrived, ...arrived])
          : state.arrived,
      batch: arrived.length > 0 ? arrived : state.batch,
    };
    setState(current);
  }

  // Each batch keeps its own timer: a later batch must not cut an earlier wash short.
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    if (state.batch.length === 0) {
      return;
    }
    const pending = timers.current;
    const batch = state.batch;
    const timer = setTimeout(() => {
      pending.delete(timer);
      setState((prev) => {
        const left = [...prev.arrived].filter((key) => !batch.includes(key));
        return left.length === prev.arrived.size
          ? prev
          : { ...prev, arrived: left.length > 0 ? new Set(left) : NONE };
      });
    }, ARRIVAL_MS);
    pending.add(timer);
  }, [state.batch]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) {
        clearTimeout(timer);
      }
      pending.clear();
    };
  }, []);

  return current.arrived;
};
