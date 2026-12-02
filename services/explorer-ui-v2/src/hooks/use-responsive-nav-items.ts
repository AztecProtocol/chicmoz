import { useMemo, useSyncExternalStore } from "react";

export interface ResponsiveBreakpoint {
  /** Inclusive upper bound on viewport width that triggers `visible`. */
  maxWidth: number;
  /** Items to keep visible at this size; the rest move to overflow. */
  visible: number;
}

export type FoldableItem = {
  /** When the item leaves the bar as it narrows: 1 leaves first. */
  foldOrder: number;
};

const subscribeToResize = (cb: () => void): (() => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};

/** How many items the breakpoints leave visible at `width`. */
export const visibleCountAt = (
  width: number,
  total: number,
  breakpoints: ResponsiveBreakpoint[],
): number => {
  for (const bp of breakpoints) {
    if (width <= bp.maxWidth) {
      return bp.visible;
    }
  }
  return total;
};

interface UseResponsiveNavItems<T> {
  primaryVisible: T[];
  primaryOverflow: T[];
}

/**
 * Keeps the `count` items that fold last, `count` clamped to the list; both
 * parts stay in list order.
 */
export const splitByFoldOrder = <T extends FoldableItem>(
  items: T[],
  count: number,
): UseResponsiveNavItems<T> => {
  const kept = new Set(
    [...items]
      .sort((a, b) => b.foldOrder - a.foldOrder)
      .slice(0, Math.min(Math.max(count, 0), items.length)),
  );
  return {
    primaryVisible: items.filter((item) => kept.has(item)),
    primaryOverflow: items.filter((item) => !kept.has(item)),
  };
};

/**
 * Splits a list of items into visible/overflow segments based on viewport
 * width. Use for nav strips that collapse into a More menu as the viewport
 * shrinks, each item leaving at its `foldOrder`. Sampled via
 * `useSyncExternalStore` on `resize`.
 */
export const useResponsiveNavItems = <T extends FoldableItem>(
  items: T[],
  breakpoints: ResponsiveBreakpoint[],
): UseResponsiveNavItems<T> => {
  const visibleCount = useSyncExternalStore(
    subscribeToResize,
    () => visibleCountAt(window.innerWidth, items.length, breakpoints),
    () => items.length,
  );

  return useMemo(
    () => splitByFoldOrder(items, visibleCount),
    [items, visibleCount],
  );
};
