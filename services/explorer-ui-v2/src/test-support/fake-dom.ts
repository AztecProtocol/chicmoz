// A DOM just large enough for react-dom to mount, update and remove a tree,
// and to run its click handlers, in tests that run without a browser DOM.
// Callers stub `window` ({ event: undefined, HTMLIFrameElement: class {} })
// and IS_REACT_ACT_ENVIRONMENT before importing react-dom/client.

type Listener = (event: unknown) => void;
type ListenerOptions = boolean | { capture?: boolean } | undefined;
const isCapture = (options: ListenerOptions) =>
  typeof options === "boolean" ? options : !!options?.capture;

export class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  private readonly listeners: {
    type: string;
    listener: Listener;
    capture: boolean;
  }[] = [];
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
  addEventListener(
    type: string,
    listener: Listener,
    options?: ListenerOptions,
  ) {
    this.listeners.push({ type, listener, capture: isCapture(options) });
  }
  removeEventListener(
    type: string,
    listener: Listener,
    options?: ListenerOptions,
  ) {
    const at = this.listeners.findIndex(
      (entry) =>
        entry.type === type &&
        entry.listener === listener &&
        entry.capture === isCapture(options),
    );
    if (at >= 0) {
      this.listeners.splice(at, 1);
    }
  }
  /** Runs this node's listeners for one phase of an event. */
  notify(event: { type: string }, capture: boolean) {
    for (const entry of [...this.listeners]) {
      if (entry.type === event.type && entry.capture === capture) {
        entry.listener(event);
      }
    }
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

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> & {
    setProperty: (name: string, value: string) => void;
  } = {
    setProperty(name: string, value: string) {
      this[name] = value;
    },
  };
  constructor(
    tag: string,
    ownerDocument: FakeDocument,
    readonly namespaceURI = "http://www.w3.org/1999/xhtml",
  ) {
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

export class FakeDocument extends FakeNode {
  constructor() {
    super(9, null);
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createElementNS(namespaceURI: string, tag: string) {
    return new FakeElement(tag, this, namespaceURI);
  }
  createTextNode(text: string) {
    return new FakeText(text, this);
  }
}

/** Every element under `node` (itself included) that `match` accepts, in document order. */
export const findAll = (
  node: FakeNode,
  match: (element: FakeElement) => boolean,
): FakeElement[] => [
  ...(node instanceof FakeElement && match(node) ? [node] : []),
  ...node.childNodes.flatMap((child) => findAll(child, match)),
];

/**
 * Clicks `target` as a browser would: the capture listeners from the top
 * down, then the bubble listeners from `target` up. react-dom listens on the
 * root container, so its handlers run as they do in a page.
 */
export const click = (target: FakeElement) => {
  const path: FakeNode[] = [];
  for (let node: FakeNode | null = target; node; node = node.parentNode) {
    path.push(node);
  }
  const event = {
    type: "click",
    target,
    bubbles: true,
    cancelable: true,
    button: 0,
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
