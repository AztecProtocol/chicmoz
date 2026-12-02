import { act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type PublicCallPages } from "./use-public-call-pages";

type Answer = {
  data?: unknown;
  isError?: boolean;
  isPlaceholderData?: boolean;
  error?: Error | null;
};

const api = vi.hoisted(() => ({
  requests: [] as string[],
  summary: {} as Answer,
  list: {} as Answer,
}));
vi.mock("~/hooks/api", () => ({
  usePublicCallRequests: (
    { by, address }: { by: string; address: string },
    { limit, offset }: { limit: number; offset: number },
    enabled: boolean,
  ) => {
    if (enabled) {
      api.requests.push(`${by}/${address}/${limit}/${offset}`);
    }
    return api.list;
  },
  usePublicCallRequestsSummary: () => api.summary,
}));

// react-dom only reads the tag of and listens on the container of a component
// that renders nothing, so this is DOM enough to run real updates.
const listening = {
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};
const newContainer = () => ({
  nodeType: 1,
  tagName: "DIV",
  ownerDocument: { nodeType: 9, ...listening },
  ...listening,
});
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
afterAll(() => {
  vi.unstubAllGlobals();
});

const { createRoot } = await import("react-dom/client");
const { usePublicCallPages } = await import("./use-public-call-pages");

const A = `0x${"0a".repeat(32)}`;
const B = `0x${"0b".repeat(32)}`;
const summaryOf = (total: number) => ({
  data: { total, staticCalls: 0, distinctContracts: 1, distinctSenders: 1 },
});
const fullPage = Array.from({ length: 20 }, (_, i) => ({ calldataHash: i }));

/** The hook mounted in a real React root, its state changed only by its own setter. */
const mount = () => {
  const root = createRoot(newContainer() as unknown as Element);
  let pages: PublicCallPages | undefined;
  const Probe = ({ address }: { address: string }) => {
    pages = usePublicCallPages("contract", address, { listed: true });
    return null;
  };
  const current = () => {
    if (!pages) {
      throw new Error("the probe did not render");
    }
    return pages;
  };
  return {
    show: (address: string) =>
      act(() => {
        root.render(<Probe address={address} />);
      }),
    turnTo: (next: number) =>
      act(() => {
        current().pagination?.onPageChange(next);
      }),
    current,
    unmount: () =>
      act(() => {
        root.unmount();
      }),
  };
};

describe("usePublicCallPages, mounted", () => {
  it("asks for the next page's offset after next, and starts another address at its first page", () => {
    api.requests = [];
    api.summary = summaryOf(45);
    api.list = { data: fullPage };
    const { show, turnTo, current, unmount } = mount();

    show(A);
    turnTo(current().pagination!.page + 1);
    show(B);
    const onB = current().pagination?.page;
    unmount();

    expect([...new Set(api.requests)]).toEqual([
      `contract/${A}/20/0`,
      `contract/${A}/20/20`,
      `contract/${B}/20/0`,
    ]);
    expect(onB).toBe(0);
  });

  it("offers no page past the API's offset cap, takes no sign of more from the previous page's rows, and keeps the way back from a failed page", () => {
    api.requests = [];
    api.summary = summaryOf(1e12);
    api.list = { data: fullPage };
    const { show, turnTo, current, unmount } = mount();

    show(A);
    const lastPage = current().pagination!.totalPages! - 1;
    turnTo(lastPage + 5);
    const lastRequest = api.requests[api.requests.length - 1];

    // Without a summary, only a full page of its own enables next.
    api.summary = { isError: true };
    api.list = { data: fullPage, isPlaceholderData: true };
    turnTo(1);
    const whileLoading = current().pagination?.hasMore;
    api.list = { error: new Error("page failed") };
    turnTo(1);
    const afterFailure = current().pagination?.page;
    unmount();

    expect(lastRequest).toBe(`contract/${A}/20/10000000`);
    expect(whileLoading).toBe(false);
    expect(afterFailure).toBe(1);
  });
});
