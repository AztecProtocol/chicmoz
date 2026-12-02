import { StrictMode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FakeDocument } from "~/test-support/fake-dom";

// react-dom reads `window` for the current event and the focused element;
// the hook reads the tab's visibility from `document`.
const doc = Object.assign(new FakeDocument(), { hidden: false });
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("document", doc);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { useArrivedKeys } = await import("./use-arrived-keys");

vi.useFakeTimers({ now: 1_795_107_335_000 });
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setHidden = (hidden: boolean) => {
  doc.hidden = hidden;
  doc.notify({ type: "visibilitychange" }, false);
};

let renders = 0;
const List = ({
  keys,
  answeredAt,
  enabled,
}: {
  keys: string[];
  answeredAt: number;
  enabled: boolean;
}) => {
  renders += 1;
  const arrived = useArrivedKeys(keys, { enabled, answeredAt });
  return <p>{keys.filter((key) => arrived.has(key)).join(" ")}</p>;
};

/** A mounted list, past its silent first answer. */
const mount = ({ strict = false } = {}) => {
  const container = doc.createElement("div");
  const root = createRoot(container as unknown as Element);
  let answeredAt = 0;
  const draw = (keys: string[], enabled = true) => {
    answeredAt += 1;
    const list = (
      <List keys={keys} answeredAt={answeredAt} enabled={enabled} />
    );
    root.render(strict ? <StrictMode>{list}</StrictMode> : list);
  };
  const marked = () => container.textContent;
  const list = {
    marked,
    answer: (keys: string[], enabled = true) => {
      act(() => draw(keys, enabled));
      return marked();
    },
    /** The tab flips, and an answer renders before React has taken the flip, as a query update can. */
    flipThenAnswer: (hidden: boolean, keys: string[]) => {
      act(() => {
        setHidden(hidden);
        flushSync(() => draw(keys));
      });
      return marked();
    },
    tick: (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      return marked();
    },
    unmount: () => act(() => root.unmount()),
  };
  list.answer(["b", "a"]);
  list.answer(["b", "a"]);
  return list;
};

describe("useArrivedKeys, mounted", () => {
  it.each([false, true])(
    "lets two overlapping batches each leave at their own deadline (Strict Mode: %s)",
    (strict) => {
      const { answer, tick, unmount } = mount({ strict });
      const seen = [
        answer(["c", "b", "a"]),
        tick(1000),
        answer(["d", "c", "b", "a"]),
        tick(499),
        tick(1),
        tick(999),
        tick(1),
      ];
      unmount();
      expect(seen).toEqual(["c", "c", "d c", "d c", "d", "d", ""]);
    },
  );

  it("clears every overdue batch when its timer fires late", () => {
    const { answer, tick, unmount } = mount();
    answer(["c", "b", "a"]);
    tick(1000);
    answer(["d", "c", "b", "a"]);
    // The page stalls for 2 s: the first deadline's timer then fires after
    // the second deadline too has passed.
    vi.setSystemTime(Date.now() + 2000);
    const late = tick(500);
    unmount();
    expect(late).toBe("");
  });

  it("leaves nothing and updates nothing once the list is disabled or unmounted with a timer pending", () => {
    const disabled = mount();
    disabled.answer(["c", "b", "a"]);
    const off = disabled.answer(["c", "b", "a"], false);
    const rendersOff = renders;
    const afterOff = disabled.tick(5000);
    const quietOff = renders === rendersOff;
    disabled.unmount();

    const unmounted = mount();
    unmounted.answer(["c", "b", "a"]);
    unmounted.unmount();
    const rendersGone = renders;
    vi.advanceTimersByTime(5000);

    expect({
      off,
      afterOff,
      quietOff,
      quietGone: renders === rendersGone,
      timers: vi.getTimerCount(),
    }).toEqual({
      off: "",
      afterOff: "",
      quietOff: true,
      quietGone: true,
      timers: 0,
    });
  });

  it("is silent for an answer taken just after the tab hides and for the catch-up just after it shows, then marks the next", () => {
    const { answer, flipThenAnswer, tick, unmount } = mount();
    const seen = [
      answer(["c", "b", "a"]),
      tick(1500),
      flipThenAnswer(true, ["d", "c", "b", "a"]),
      flipThenAnswer(false, ["e", "d", "c", "b", "a"]),
      answer(["f", "e", "d", "c", "b", "a"]),
    ];
    unmount();
    expect(seen).toEqual(["c", "", "", "", "f"]);
  });
});
