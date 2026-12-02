import { describe, expect, it } from "vitest";
import {
  ARRIVAL_MS,
  type Arrivals,
  type ArrivalView,
  NO_ARRIVALS,
  SEEN_KEPT,
  arrivedKeys,
  drawBatches,
  expireBatches,
  nextExpiry,
  takeView,
} from "./use-arrived-keys";

type Step =
  | (Partial<ArrivalView> & { keys: string[]; answeredAt: number })
  | { drawAt: number }
  | { expireAt: number };

/** The keys marked new after each step of one list's life. */
const marked = (...steps: Step[]) => {
  let arrivals: Arrivals = NO_ARRIVALS;
  return steps.map((step) => {
    if ("drawAt" in step) {
      arrivals = { ...arrivals, batches: drawBatches(arrivals.batches, step.drawAt) };
    } else if ("expireAt" in step) {
      arrivals = { ...arrivals, batches: expireBatches(arrivals.batches, step.expireAt) };
    } else {
      arrivals = takeView(arrivals, { enabled: true, hidden: false, hides: 0, ...step });
    }
    return [...arrivedKeys(arrivals.batches)];
  });
};

/** The keys each answer brings in as new, the batches never expiring. */
const arrivals = (...views: Step[]) => {
  const all = marked(...views);
  return all.map((keys, i) => keys.slice(i > 0 ? all[i - 1].length : 0));
};

const heights = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => String(from - i));

describe("takeView", () => {
  it("is silent for the first answer after the list is shown, cached or not, then marks what later answers bring in on top", () => {
    expect(
      arrivals(
        { keys: [], answeredAt: 0 },
        { keys: ["c", "b", "a"], answeredAt: 1 },
        { keys: ["c", "b", "a"], answeredAt: 2 },
        { keys: ["e", "d", "c", "b"], answeredAt: 3 },
      ),
    ).toEqual([[], [], [], ["e", "d"]]);
    expect(
      arrivals(
        { keys: ["c", "b", "a"], answeredAt: 5 },
        { keys: ["f", "e", "d", "c"], answeredAt: 6 },
        { keys: ["g", "f", "e", "d"], answeredAt: 7 },
      ),
    ).toEqual([[], [], ["g"]]);
  });

  it("treats rows that enter below a seen row as fill", () => {
    expect(
      arrivals(
        { keys: heights(100, 91), answeredAt: 1 },
        { keys: heights(100, 91), answeredAt: 2 },
        { keys: heights(98, 89), answeredAt: 3 },
        { keys: ["100b", "99b", ...heights(98, 91)], answeredAt: 4 },
      ),
    ).toEqual([[], [], [], ["100b", "99b"]]);
  });

  it("marks nothing when the rows share none with those seen, but marks rows that come into an empty list", () => {
    expect(
      arrivals(
        { keys: heights(100, 98), answeredAt: 1 },
        { keys: heights(100, 98), answeredAt: 2 },
        { keys: heights(97, 95), answeredAt: 3 },
        { keys: ["98b", ...heights(97, 96)], answeredAt: 4 },
      ),
    ).toEqual([[], [], [], ["98b"]]);
    expect(
      arrivals(
        { keys: [], answeredAt: 1 },
        { keys: [], answeredAt: 2 },
        { keys: ["a"], answeredAt: 3 },
      ),
    ).toEqual([[], [], ["a"]]);
  });

  it("is silent while the tab is hidden and for the first answer after it shows, even one that changes nothing", () => {
    expect(
      arrivals(
        { keys: ["b", "a"], answeredAt: 1 },
        { keys: ["b", "a"], answeredAt: 2 },
        { keys: ["c", "b"], answeredAt: 3, hidden: true, hides: 1 },
        { keys: ["c", "b"], answeredAt: 4, hides: 1 },
        { keys: ["d", "c"], answeredAt: 5, hides: 1 },
      ),
    ).toEqual([[], [], [], [], ["d"]]);
  });

  it("is silent for a list first shown in a hidden tab until an answer after the tab shows", () => {
    expect(
      arrivals(
        { keys: [], answeredAt: 0, hidden: true },
        { keys: ["b", "a"], answeredAt: 1, hidden: true },
        { keys: ["c", "b"], answeredAt: 2 },
        { keys: ["d", "c"], answeredAt: 3 },
      ),
    ).toEqual([[], [], [], ["d"]]);
  });

  it("keeps the last SEEN_KEPT keys: one that comes back on top within them is not new, one forgotten is", () => {
    const answers = Array.from({ length: SEEN_KEPT + 1 }, (_, i) => ({
      keys: [String(i + 1), String(i)],
      answeredAt: i + 1,
    }));
    const last = SEEN_KEPT + 1;
    expect(
      arrivals(
        ...answers,
        { keys: ["50", String(last)], answeredAt: last + 1 },
        { keys: ["0", "50"], answeredAt: last + 2 },
      ).slice(-2),
    ).toEqual([[], ["0"]]);
  });
});

describe("arrival batches", () => {
  it("each leave ARRIVAL_MS after they are drawn, and none outlives the list's live view", () => {
    const steps: Step[] = [
      { keys: ["a"], answeredAt: 1 },
      { keys: ["a"], answeredAt: 2 },
      // Two answers before one draw: both batches start at the draw.
      { keys: ["b", "a"], answeredAt: 3 },
      { keys: ["c", "b", "a"], answeredAt: 4 },
      { drawAt: 0 },
      { keys: ["d", "c", "b", "a"], answeredAt: 5 },
      { drawAt: 1000 },
      { expireAt: ARRIVAL_MS - 1 },
      { expireAt: ARRIVAL_MS },
      // Off its live view and back: "x" arrives again, on its own clock.
      { keys: ["x"], answeredAt: 6, enabled: false },
      { keys: ["y"], answeredAt: 6 },
      { keys: ["y"], answeredAt: 7 },
      { keys: ["x", "y"], answeredAt: 8 },
      { drawAt: 1200 },
      { expireAt: 1000 + ARRIVAL_MS },
      { expireAt: 1200 + ARRIVAL_MS },
    ];
    expect(marked(...steps).slice(4)).toEqual([
      ["b", "c"],
      ["b", "c", "d"],
      ["b", "c", "d"],
      ["b", "c", "d"],
      ["d"],
      [],
      [],
      [],
      ["x"],
      ["x"],
      ["x"],
      [],
    ]);
  });

  it("names the next deadline, and draws or expires nothing when there is nothing to do", () => {
    const drawn = drawBatches([{ keys: ["a"] }, { keys: ["b"], until: 900 }], 0);
    expect(nextExpiry(drawn)).toBe(900);
    expect(drawBatches(drawn, 50)).toBe(drawn);
    expect(expireBatches(drawn, 899)).toBe(drawn);
    expect(nextExpiry([])).toBeUndefined();
  });
});
