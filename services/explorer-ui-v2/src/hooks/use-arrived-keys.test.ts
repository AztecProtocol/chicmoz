import { afterAll, describe, expect, it, vi } from "vitest";

// One mounted component's hooks, kept across calls as React keeps them.
const r = vi.hoisted(() => ({
  slots: [] as unknown[],
  committed: [] as (readonly unknown[] | undefined)[],
  pass: [] as [number, () => void, readonly unknown[]][],
  i: 0,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useState: (initial: unknown) => {
    const i = r.i++;
    if (!(i in r.slots)) {
      r.slots[i] =
        typeof initial === "function" ? (initial as () => unknown)() : initial;
    }
    return [
      r.slots[i],
      (next: unknown) => {
        r.slots[i] =
          typeof next === "function"
            ? (next as (prev: unknown) => unknown)(r.slots[i])
            : next;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const i = r.i++;
    if (!(i in r.slots)) {
      r.slots[i] = { current: initial };
    }
    return r.slots[i];
  },
  useEffect: (effect: () => void, deps: readonly unknown[]) => {
    r.pass.push([r.i++, effect, deps]);
  },
}));
vi.stubGlobal("document", {
  hidden: false,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
});

const { ARRIVAL_MS, SEEN_KEPT, UNSEEDED, arrivalsOf, useArrivedKeys } =
  await import("./use-arrived-keys");

type Step = {
  keys: string[];
  fetching?: boolean;
  hidden?: boolean;
  hides?: number;
  enabled?: boolean;
};

/** The keys marked new at each step of one list's life. */
const arrivals = (...steps: Step[]) => {
  let tracker = UNSEEDED;
  return steps.map((step) => {
    const next = arrivalsOf(tracker, {
      enabled: true,
      fetching: false,
      hidden: false,
      hides: 0,
      ...step,
    });
    tracker = next.tracker;
    return next.arrived;
  });
};

describe("arrivalsOf", () => {
  it("is silent for the first rows, then marks only the keys that join", () => {
    expect(
      arrivals(
        { keys: [], fetching: true },
        { keys: ["c", "b", "a"] },
        { keys: ["d", "c", "b"] },
        { keys: ["c", "d", "b"] },
      ),
    ).toEqual([[], [], ["d"], []]);
  });

  it("marks a burst of keys together", () => {
    expect(
      arrivals({ keys: ["c", "b", "a"] }, { keys: ["f", "e", "d", "c", "b"] }),
    ).toEqual([[], ["f", "e", "d"]]);
  });

  it("is silent while a cached list taken on back-navigation catches up", () => {
    expect(
      arrivals(
        { keys: ["b", "a"], fetching: true },
        { keys: ["d", "c", "b"] },
        { keys: ["e", "d", "c"] },
      ),
    ).toEqual([[], [], ["e"]]);
  });

  it("is silent for what changed while the tab was hidden, and for the first change after it returns", () => {
    expect(
      arrivals(
        { keys: ["b", "a"] },
        { keys: ["c", "b"], hidden: true, hides: 1 },
        { keys: ["d", "c"], hides: 1 },
        { keys: ["e", "d"], hides: 1 },
        { keys: ["g", "f", "e"], hides: 2 },
        { keys: ["h", "g", "f"], hides: 2 },
      ),
    ).toEqual([[], [], [], ["e"], [], ["h"]]);
  });

  it("is silent when every row is new", () => {
    expect(
      arrivals(
        { keys: ["b", "a"] },
        { keys: ["d", "c"] },
        { keys: ["e", "d"] },
      ),
    ).toEqual([[], [], ["e"]]);
  });

  it("keeps the last SEEN_KEPT keys: a row that comes back within them is not new, one forgotten is", () => {
    const window = (newest: number) => [String(newest), String(newest - 1)];
    const steps = Array.from({ length: SEEN_KEPT }, (_, i) => ({
      keys: window(i + 1),
    }));
    const marked = arrivals(
      ...steps,
      { keys: ["50", ...window(SEEN_KEPT)] },
      { keys: ["0", ...window(SEEN_KEPT)] },
    );

    expect(marked.slice(-2)).toEqual([[], ["0"]]);
  });

  it("starts again, silently, after the list leaves its live view", () => {
    expect(
      arrivals(
        { keys: ["b", "a"] },
        { keys: ["y", "x"], enabled: false },
        { keys: ["d", "c", "b"] },
        { keys: ["e", "d", "c"] },
      ),
    ).toEqual([[], [], [], ["e"]]);
  });
});

const List = (props: { keys: string[]; fetching?: boolean }) =>
  useArrivedKeys(props.keys, { fetching: props.fetching });

/** One committed render: the list re-runs until its state settles, then its changed effects run. */
const render = (keys: string[], options: { fetching?: boolean } = {}) => {
  let arrived: ReadonlySet<string>;
  let before: unknown[];
  do {
    before = [...r.slots];
    r.i = 0;
    r.pass = [];
    arrived = List({ keys, ...options });
  } while (r.slots.some((slot, i) => slot !== before[i]));
  for (const [i, effect, deps] of r.pass) {
    if (!r.committed[i]?.every((dep, k) => dep === deps[k])) {
      r.committed[i] = deps;
      effect();
    }
  }
  return [...arrived];
};

vi.useFakeTimers();
afterAll(() => {
  vi.useRealTimers();
});

describe("useArrivedKeys", () => {
  it("keeps each batch through other renders for ARRIVAL_MS, on its own timer", () => {
    render(["b", "a"]);
    expect(render(["c", "b", "a"])).toEqual(["c"]);
    vi.advanceTimersByTime(ARRIVAL_MS / 2);
    expect(render(["c", "b", "a"], { fetching: true })).toEqual(["c"]);
    expect(render(["d", "c", "b"])).toEqual(["c", "d"]);
    vi.advanceTimersByTime(ARRIVAL_MS / 2);
    expect(render(["d", "c", "b"])).toEqual(["d"]);
    vi.advanceTimersByTime(ARRIVAL_MS / 2);
    expect(render(["d", "c", "b"])).toEqual([]);
  });
});
