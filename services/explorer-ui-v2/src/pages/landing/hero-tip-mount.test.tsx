import { type UiBlockTable } from "@chicmoz-pkg/types";
import { type ReactNode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";

// A DOM just large enough for react-dom to mount, update and remove what
// HeroTip renders, so node identity across renders can be observed.
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  constructor(
    readonly nodeType: number,
    readonly ownerDocument: FakeDocument | null,
  ) {}
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes = [];
    if (text && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(text));
    }
  }
  appendChild(child: FakeNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    const at = this.childNodes.indexOf(child);
    if (at < 0) {
      throw new Error("removeChild: not a child of this node");
    }
    this.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  // react-dom listens on the root; nothing here dispatches events.
  addEventListener() {
    return undefined;
  }
  removeEventListener() {
    return undefined;
  }
}
class FakeText extends FakeNode {
  constructor(
    public nodeValue: string,
    ownerDocument: FakeDocument,
  ) {
    super(3, ownerDocument);
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(text: string) {
    this.nodeValue = text;
  }
}
class FakeElement extends FakeNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tag.toUpperCase();
  }
  get nodeName() {
    return this.tagName;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
}
class FakeDocument extends FakeNode {
  constructor() {
    super(9, null);
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string) {
    return new FakeText(text, this);
  }
}

// react-dom reads `window` for the current event and the focused element.
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { createRoot } = await import("react-dom/client");
const { HeroTip } = await import("./hero-tip");

const NOW = 1_795_107_335_000;
vi.useFakeTimers({ now: NOW });
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const block = (height: number): UiBlockTable => ({
  blockHash: `0x${height.toString(16).padStart(64, "0")}`,
  height: BigInt(height),
  checkpointNumber: null,
  timestamp: NOW + 60_000,
  txEffectsLength: 0,
  nativeStatus: "proposed",
  orphan: false,
});

const findByClass = (node: FakeNode, prefix: string): FakeNode | undefined =>
  node instanceof FakeElement && node.getAttribute("class")?.startsWith(prefix)
    ? node
    : node.childNodes
        .map((child) => findByClass(child, prefix))
        .find((found) => found !== undefined);

/** A mounted HeroTip, shown the block at `height` as the tip of `listed`. */
const mount = () => {
  const container = new FakeDocument().createElement("div");
  const root = createRoot(container as unknown as Element);
  return {
    show: (height: number, listed = [height, height - 1]) =>
      act(() => {
        root.render(
          <HeroTip
            chainInfo={undefined}
            rhythm={undefined}
            observedAt={Date.now()}
            finalizedBlock={undefined}
            latestBlock={block(height)}
            listedHashes={listed.map((at) => block(at).blockHash)}
            provenBlock={undefined}
          />,
        );
      }),
    tick: (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      }),
    count: () => findByClass(container, "clock-num"),
    unmount: () =>
      act(() => {
        root.unmount();
      }),
  };
};

describe("HeroTip's latest-block clock, mounted", () => {
  it("replaces the count's node for each new latest block, not for the same block again, and ticks in between", () => {
    const { show, tick, count, unmount } = mount();

    show(12);
    const first = count();
    tick(2_000);
    const ticked = count()?.textContent;
    show(12);
    const again = count();
    show(13);
    const second = count();
    const restarted = second?.textContent;
    tick(1_000);
    show(14);
    const third = count();
    unmount();

    const cued = (node: FakeNode | undefined) =>
      node instanceof FakeElement &&
      node.getAttribute("class")?.includes("fresh");

    expect({
      ticked,
      restarted,
      sameBlockKeepsNode: again === first,
      newBlockReplacesNode: [second !== first, third !== second],
      cue: [cued(first), cued(second), cued(third)],
    }).toEqual({
      ticked: "2.0s",
      restarted: "0.0s",
      sameBlockKeepsNode: true,
      newBlockReplacesNode: [true, true],
      cue: [false, true, true],
    });
  });

  it("keeps the count's node and keeps counting when the latest block goes back to one shown before and returns", () => {
    const { show, tick, count, unmount } = mount();

    show(12);
    show(13);
    const shown = count();
    tick(1_000);
    show(12);
    const back = count();
    tick(1_000);
    show(13);
    const returned = count();
    const counted = returned?.textContent;
    unmount();

    expect({
      keepsNode: [back === shown, returned === shown],
      counted,
    }).toEqual({ keepsNode: [true, true], counted: "2.0s" });
  });

  it("keeps the count's node, its count and its cue when the tip becomes a block the list held below it", () => {
    const { show, tick, count, unmount } = mount();

    const classOf = (node: FakeNode | undefined) =>
      node instanceof FakeElement ? node.getAttribute("class") : undefined;

    show(101, [101, 100]);
    const shown = count();
    const cue = classOf(shown);
    tick(2_000);
    show(100, [100]);
    const after = count();
    const counted = after?.textContent;
    const cueAfter = classOf(after);
    unmount();

    expect({
      keepsNode: after === shown,
      counted,
      cue: [cue, cueAfter],
    }).toEqual({
      keepsNode: true,
      counted: "2.0s",
      cue: ["clock-num", "clock-num"],
    });
  });
});
