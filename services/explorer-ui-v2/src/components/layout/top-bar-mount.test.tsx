import { type ReactNode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  FakeDocument,
  type FakeElement,
  type FakeNode,
  click,
  findAll,
} from "~/test-support/fake-dom";

// The viewport's width answers both `innerWidth` and the stylesheet's
// max-width queries; resizing tells every listener of either.
const viewport = { width: 1280, listeners: new Set<() => void>() };
const listen = (_type: string, listener: () => void) => {
  viewport.listeners.add(listener);
};
const unlisten = (_type: string, listener: () => void) => {
  viewport.listeners.delete(listener);
};
const assign = vi.fn();
// Web fonts that never finish loading, unless a test hands `ready` a promise
// it settles.
const fontsNeverReady = new Promise<void>(() => undefined);
const fonts = {
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  ready: fontsNeverReady,
};
const doc: FakeDocument & { fonts?: typeof fonts } = Object.assign(
  new FakeDocument(),
  { fonts },
);
// Whether the search box is wide enough for its full hint, as measured
// whenever its observers are told the box resized, and how often it was.
const box = {
  fitsHint: true,
  measurements: 0,
  observers: new Set<() => void>(),
};
class FakeResizeObserver {
  constructor(private readonly onResize: () => void) {}
  observe() {
    box.observers.add(this.onResize);
  }
  disconnect() {
    box.observers.delete(this.onResize);
  }
}
vi.stubGlobal("ResizeObserver", FakeResizeObserver);
vi.mock("~/lib/placeholder-fits", () => ({
  placeholderFits: () => {
    box.measurements += 1;
    return box.fitsHint;
  },
}));
const resizeBox = (fitsHint: boolean) =>
  act(() => {
    box.fitsHint = fitsHint;
    for (const onResize of [...box.observers]) {
      onResize();
    }
  });
// react-dom reads `window` for the current event and the focused element,
// and maps composition events only where it finds a document and
// CompositionEvent when it loads.
vi.stubGlobal("window", {
  event: undefined,
  HTMLIFrameElement: class {},
  document: doc,
  CompositionEvent: class {},
  location: { assign },
  get innerWidth() {
    return viewport.width;
  },
  addEventListener: listen,
  removeEventListener: unlisten,
  matchMedia: (query: string) => ({
    get matches() {
      return viewport.width <= Number(/max-width: (\d+)px/.exec(query)?.[1]);
    },
    addEventListener: listen,
    removeEventListener: unlisten,
  }),
});
vi.stubGlobal("document", doc);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      to,
      className,
      children,
    }: {
      to: string;
      className?: string;
      children: ReactNode;
    }) => createElement("a", { href: to, className }, children),
  };
});
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "system", setTheme: () => undefined }),
}));
vi.mock("~/hooks/use-chain-health", () => ({
  useChainHealth: () => ({ label: "live", dotClass: "dot", reason: "" }),
}));
vi.mock("~/api", () => ({ searchL2Api: {} }));
vi.mock("./network-selector", () => ({ NetworkSelector: () => null }));
vi.mock("./version-selector", () => ({ VersionSelector: () => null }));

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { TopBar } = await import("./top-bar");
type Active = Parameters<typeof TopBar>[0]["active"];

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Fires a bubbling `type` event at `target`, through the capture and bubble listeners as `click` does. */
const fire = (target: FakeElement, type: string, data = "") => {
  const path: FakeNode[] = [];
  for (let node: FakeNode | null = target; node; node = node.parentNode) {
    path.push(node);
  }
  const event = {
    type,
    target,
    data,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    timeStamp: Date.now(),
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      return undefined;
    },
  };
  for (const node of [...path].reverse()) {
    node.notify(event, true);
  }
  for (const node of path) {
    node.notify(event, false);
  }
};

const mount = ({
  active = "blocks",
  width = 1280,
}: { active?: Active; width?: number } = {}) => {
  viewport.width = width;
  const container = doc.createElement("div");
  const root = createRoot(container as unknown as Element);
  const one = (match: (element: FakeElement) => boolean) =>
    findAll(container, match)[0] as FakeElement | undefined;
  const byClass = (name: string) =>
    one((element) =>
      (element.getAttribute("class") ?? "").split(" ").includes(name),
    );
  let firstPaint: string | null = null;
  act(() => {
    // A synchronous render returns once its layout effects and the renders
    // they cause are done, and before an update from a passive effect, which
    // React may apply after the browser paints.
    flushSync(() => root.render(<TopBar active={active} />));
    firstPaint =
      one((element) => element.tagName === "INPUT")?.getAttribute(
        "placeholder",
      ) ?? null;
  });
  return {
    /** The search's placeholder as the first paint shows it. */
    firstPaint,
    byClass,
    the: (name: string) => {
      const element = byClass(name);
      if (!element) {
        throw new Error(`no .${name} in the bar`);
      }
      return element;
    },
    input: () => {
      const element = one((candidate) => candidate.tagName === "INPUT");
      if (!element) {
        throw new Error("no input in the bar");
      }
      return element;
    },
    /** The bar's own children, by their first class. */
    order: () =>
      (container.firstChild?.childNodes ?? []).map(
        (child) =>
          (child as FakeElement).getAttribute("class")?.split(" ")[0] ?? "",
      ),
    resize: (width: number) =>
      act(() => {
        viewport.width = width;
        for (const listener of [...viewport.listeners]) {
          listener();
        }
      }),
    unmount: () => act(() => root.unmount()),
  };
};

describe("TopBar, mounted", () => {
  it("opens the More menu as a disclosure, and opens the search page on an empty search", () => {
    const { byClass, the, unmount } = mount();
    const closed = {
      expanded: the("more-btn").getAttribute("aria-expanded"),
      panel: byClass("more-dropdown"),
    };
    act(() => click(the("more-btn")));
    const panelId = the("more-dropdown").getAttribute("id");
    const open = {
      expanded: the("more-btn").getAttribute("aria-expanded"),
      controlsPanel:
        panelId !== null &&
        the("more-btn").getAttribute("aria-controls") === panelId,
    };
    act(() => fire(the("search"), "submit"));
    unmount();

    expect({ closed, open }).toEqual({
      closed: { expanded: "false", panel: undefined },
      open: { expanded: "true", controlsPanel: true },
    });
    expect(assign).toHaveBeenCalledWith("/search");
  });

  it("moves the search's input below the menu at 720 px and back without replacing it", () => {
    const { input, order, resize, unmount } = mount();
    const wide = input();
    const wideOrder = order();
    resize(390);
    const narrow = input();
    const narrowOrder = order();
    resize(1280);
    const back = input();
    unmount();

    expect({
      wideOrder,
      narrowOrder,
      kept: [narrow === wide, back === wide],
    }).toEqual({
      wideOrder: ["brand", "chainpill", "search", "topnav", "more-menu"],
      narrowOrder: ["brand", "chainpill", "more-menu", "search"],
      kept: [true, true],
    });
  });

  it("leaves the search in place while an input method composes in it, and moves it once the composition ends", () => {
    const { input, order, resize, unmount } = mount();
    resize(721);
    const field = input();
    act(() => fire(field, "compositionstart"));
    resize(720);
    const composing = order();
    act(() => fire(field, "compositionend", "ab"));
    const done = order();
    const kept = input() === field;
    unmount();

    expect({ composing, done, kept }).toEqual({
      composing: ["brand", "chainpill", "search", "topnav", "more-menu"],
      done: ["brand", "chainpill", "topnav", "more-menu", "search"],
      kept: true,
    });
  });

  it('reads "search…" in a box too narrow for the full hint, from the first paint, on the same input and through a composition', () => {
    const placeholder = (field: FakeElement) => field.getAttribute("placeholder");
    box.fitsHint = false;
    const opensNarrow = mount();
    const { firstPaint } = opensNarrow;
    opensNarrow.unmount();

    box.fitsHint = true;
    const { input, order, unmount } = mount();
    const field = input();
    const wide = placeholder(field);
    const wideOrder = order();
    act(() => fire(field, "compositionstart"));
    resizeBox(false);
    const narrow = placeholder(input());
    const composingOrder = order();
    act(() => fire(field, "compositionend", "ab"));
    resizeBox(true);
    const back = placeholder(input());
    const kept = input() === field;
    unmount();

    expect({ firstPaint, wide, narrow, back, kept, composingOrder }).toEqual({
      firstPaint: "search…",
      wide: "search number, hash or address…",
      narrow: "search…",
      back: "search number, hash or address…",
      kept: true,
      composingOrder: wideOrder,
    });
  });

  it("measures the hint again once the web fonts are ready, and not after it unmounts", async () => {
    const settleable = () => {
      let settle: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        settle = resolve;
      });
      fonts.ready = ready;
      // The hook's `then` was queued first, so it has run once this resolves.
      return () =>
        act(async () => {
          settle();
          await ready;
        });
    };
    try {
      box.fitsHint = true;
      const fontsReady = settleable();
      const bar = mount();
      const before = bar.input().getAttribute("placeholder");
      // The web font draws the hint wider than the fallback did.
      box.fitsHint = false;
      await fontsReady();
      const afterReady = bar.input().getAttribute("placeholder");
      bar.unmount();

      const lateFontsReady = settleable();
      mount().unmount();
      const measuredAtUnmount = box.measurements;
      await lateFontsReady();
      const measuredLate = box.measurements - measuredAtUnmount;

      expect({ before, afterReady, measuredLate }).toEqual({
        before: "search number, hash or address…",
        afterReady: "search…",
        measuredLate: 0,
      });
    } finally {
      fonts.ready = fontsNeverReady;
      box.fitsHint = true;
    }
  });

  it("mounts where the browser has no font API or ResizeObserver", () => {
    doc.fonts = undefined;
    vi.stubGlobal("ResizeObserver", undefined);
    box.fitsHint = false;
    try {
      const { firstPaint, unmount } = mount();
      unmount();
      expect(firstPaint).toBe("search…");
    } finally {
      doc.fonts = fonts;
      vi.stubGlobal("ResizeObserver", FakeResizeObserver);
      box.fitsHint = true;
    }
  });

  it("at 1100 px folds Epochs first and marks the More button and its entry on the Epochs page", () => {
    const { byClass, the, unmount } = mount({ active: "epochs", width: 1100 });
    const hrefs = (root: FakeElement | undefined, match = "") =>
      root
        ? findAll(
            root,
            (element) =>
              element.tagName === "A" &&
              (element.getAttribute("class") ?? "").includes(match),
          ).map((link) => link.getAttribute("href"))
        : [];
    const bar = hrefs(the("topnav"));
    const moreMarked = (the("more-btn").getAttribute("class") ?? "").includes(
      "active",
    );
    act(() => click(the("more-btn")));
    const markedEntries = hrefs(byClass("more-dropdown"), "active");
    unmount();

    expect({ bar, moreMarked, markedEntries }).toEqual({
      bar: ["/blocks", "/checkpoints", "/tx-effects", "/contracts"],
      moreMarked: true,
      markedEntries: ["/epochs"],
    });
  });
});
