import { useState } from "react";

// Five answers of the latest list (20 blocks each), so a tip that moves back
// to a block an earlier answer listed is still known.
const HAD_KEYS_KEPT = 100;

type Seen = {
  key: string | undefined;
  /** The key whose first showing started the count: it changes only with `at`. */
  since: string | undefined;
  /** When this component first had `since` (ms). */
  at: number;
  /** Whether `since` replaced an earlier key, so `at` is when it arrived rather than when the page first had one. */
  arrived: boolean;
  /** The keys had, as `key` or listed, newest first. */
  had: readonly string[];
};

const remember = (
  had: readonly string[],
  key: string | undefined,
  listed: readonly string[],
): readonly string[] =>
  [...new Set([...(key === undefined ? [] : [key]), ...listed, ...had])].slice(
    0,
    HAD_KEYS_KEPT,
  );

/**
 * When this component first had `key`, taken again only for a key it never
 * had before, as `key` or in an earlier `listed`: a key coming back, an
 * earlier listed key becoming `key`, or a render without one keeps the time.
 */
export const useFirstSeenAt = (
  key: string | undefined,
  listed: readonly string[] = [],
): Seen => {
  // Room for `key` beside the list, so one update always holds them all.
  const kept = listed.slice(0, HAD_KEYS_KEPT - 1);
  const [seen, setSeen] = useState<Seen>(() => ({
    key,
    since: key,
    at: Date.now(),
    arrived: false,
    had: remember([], key, kept),
  }));
  const unknown = (hash: string) => !seen.had.includes(hash);
  if (
    key === seen.key &&
    (key === undefined || !unknown(key)) &&
    !kept.some(unknown)
  ) {
    return seen;
  }
  const isNew = key !== undefined && key !== seen.key && unknown(key);
  const next: Seen = {
    key,
    since: isNew ? key : seen.since,
    at: isNew ? Date.now() : seen.at,
    arrived: seen.arrived || (isNew && seen.had.length > 0),
    had: remember(seen.had, key, kept),
  };
  setSeen(next);
  return next;
};
