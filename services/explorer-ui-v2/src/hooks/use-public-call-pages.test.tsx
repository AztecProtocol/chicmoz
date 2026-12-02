import { type PublicCallRequest } from "@chicmoz-pkg/types";
import { type ReactNode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  FakeDocument,
  type FakeElement,
  click,
  findAll,
} from "~/test-support/fake-dom";

/** The fields of a query result the pages read, as TanStack Query sets them. */
type Answer = {
  status: "pending" | "error" | "success";
  data?: unknown;
  isPending: boolean;
  isError: boolean;
  isSuccess: boolean;
  isLoading: boolean;
  isFetching: boolean;
  isFetched: boolean;
  isPlaceholderData: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
};

const api = vi.hoisted(() => ({
  requests: [] as string[],
  summary: undefined as unknown,
  // The list's answer for one offset.
  list: (() => undefined) as (offset: number) => unknown,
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
    return api.list(offset);
  },
  usePublicCallRequestsSummary: () => api.summary,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
}));

vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const { createRoot } = await import("react-dom/client");
const { usePublicCallPages } = await import("./use-public-call-pages");
const { PagedPublicCallRequests } = await import(
  "~/components/data/paged-public-call-requests"
);

const refetch = () => Promise.resolve();
const base = {
  isPending: false,
  isError: false,
  isSuccess: false,
  isLoading: false,
  isFetching: false,
  isFetched: true,
  isPlaceholderData: false,
  error: null,
  refetch,
};
const answered = (data: unknown): Answer => ({
  ...base,
  status: "success",
  data,
  isSuccess: true,
});
/** A failed request; TanStack keeps the last good answer, if any, beside the error. */
const failed = (data?: unknown): Answer => ({
  ...base,
  status: "error",
  data,
  isError: true,
  error: new Error("failed"),
});
/** No answer yet: asked (fetching), paused offline or not asked at all. */
const waiting = ({
  fetching,
  failedBefore = false,
}: {
  fetching: boolean;
  failedBefore?: boolean;
}): Answer => ({
  ...base,
  status: "pending",
  isPending: true,
  isLoading: fetching,
  isFetching: fetching,
  isFetched: failedBefore,
});
/** The previous page's rows, kept while this page loads. */
const previous = (data: unknown): Answer => ({
  ...answered(data),
  isFetching: true,
  isPlaceholderData: true,
});
const counted = (total: number) =>
  answered({ total, staticCalls: 0, distinctContracts: 1, distinctSenders: 1 });

const A = `0x${"0a".repeat(32)}`;
const B = `0x${"0b".repeat(32)}`;
const call = (i: number): PublicCallRequest => ({
  msgSender: B,
  contractAddress: A,
  isStaticCall: false,
  calldataHash: `0x${i.toString(16).padStart(64, "0")}`,
  callType: "revertible",
  timestamp: 1_700_000_000_000 - i,
});
const fullPage = Array.from({ length: 20 }, (_, i) => call(i));

/** The hook and the calls list it drives, mounted in a React root. */
const mount = () => {
  const container = new FakeDocument().createElement("div");
  const root = createRoot(container as unknown as Element);
  const Probe = ({ address, listed }: { address: string; listed: boolean }) => {
    const pages = usePublicCallPages("contract", address, { listed });
    return (
      <>
        <span className="figure">{pages.figure((s) => s.total)}</span>
        <PagedPublicCallRequests calls={pages} />
      </>
    );
  };
  const button = (label: string): FakeElement | undefined =>
    findAll(container, (el) => el.getAttribute("aria-label") === label)[0];
  return {
    show: (address: string, listed = true) =>
      act(() => {
        root.render(<Probe address={address} listed={listed} />);
      }),
    press: (label: string) => {
      const target = button(label);
      if (!target) {
        throw new Error(`no "${label}" button`);
      }
      act(() => {
        click(target);
      });
    },
    /** Whether a button with this name is shown and can be pressed. */
    offers: (label: string) => {
      const target = button(label);
      return !!target && target.getAttribute("disabled") === null;
    },
    text: () => container.textContent,
    figure: () =>
      findAll(container, (el) => el.getAttribute("class") === "figure")[0]
        ?.textContent,
    busy: () =>
      findAll(container, (el) => el.getAttribute("aria-busy") === "true")
        .length > 0,
    unmount: () =>
      act(() => {
        root.unmount();
      }),
  };
};

const reset = (summary: Answer, list: (offset: number) => Answer) => {
  api.requests = [];
  api.summary = summary;
  api.list = list;
};

describe("usePublicCallPages with its calls list, mounted", () => {
  it("asks for no page while not listed, the next page's offset on next, and another address's first page", () => {
    reset(counted(45), () => answered(fullPage));
    const pages = mount();

    pages.show(A, false);
    const unlisted = [...api.requests];
    pages.show(A);
    pages.press("next page");
    pages.show(B);
    const onB = pages.text();
    pages.unmount();

    expect(unlisted).toEqual([]);
    expect([...new Set(api.requests)]).toEqual([
      `contract/${A}/20/0`,
      `contract/${A}/20/20`,
      `contract/${B}/20/0`,
    ]);
    expect(onB).toContain("page 1 of 3");
  });

  it("says no calls only after an empty answer, and marks the previous page's rows while the next loads", () => {
    reset(counted(45), () => waiting({ fetching: false }));
    const pages = mount();

    pages.show(A);
    const paused = pages.text();
    api.list = (offset) =>
      offset === 0 ? answered(fullPage) : previous(fullPage);
    pages.show(A);
    const ownBusy = pages.busy();
    pages.press("next page");
    const keptBusy = pages.busy();
    api.list = () => answered([]);
    pages.show(A);
    const empty = pages.text();
    pages.unmount();

    expect(paused).toContain("loading public calls");
    expect(paused).not.toContain("no public call requests");
    expect([ownBusy, keptBusy]).toEqual([false, true]);
    expect(empty).toContain("no public call requests");
  });

  it("counts nothing from a summary whose latest request failed, though an older answer is kept beside the error", () => {
    // The summary answered 0, calls arrived, and its refetch failed.
    reset(failed(counted(0).data), () => answered(fullPage));
    const pages = mount();

    pages.show(A);
    const figure = pages.figure();
    const text = pages.text();
    const next = pages.offers("next page");
    pages.unmount();

    expect(figure).toBe("—");
    expect(text).toMatch(/page 1(?! of)/);
    expect(next).toBe(true);
  });

  it("keeps the page it moved to when the total shrank past it and grows back, and keeps previous while the summary is retried", () => {
    // Later pages are short, so only being past the first offers the way back.
    reset(counted(45), (offset) =>
      answered(offset === 0 ? fullPage : fullPage.slice(0, 5)),
    );
    const pages = mount();

    pages.show(A);
    pages.press("page 3");
    api.summary = counted(40);
    pages.show(A);
    api.summary = counted(41);
    pages.show(A);
    const afterGrowth = pages.text();
    api.summary = waiting({ fetching: true, failedBefore: true });
    pages.show(A);
    const previousWhileRetried = pages.offers("previous page");
    pages.unmount();

    expect([...new Set(api.requests)]).toEqual([
      `contract/${A}/20/0`,
      `contract/${A}/20/40`,
      `contract/${A}/20/20`,
    ]);
    expect(afterGrowth).toContain("page 2 of 3");
    expect(previousWhileRetried).toBe(true);
  });

  it("offers no page past the API's offset cap, and keeps the pages from a failed page", () => {
    reset(counted(1e12), (offset) =>
      offset === 0 ? answered(fullPage) : failed(),
    );
    const pages = mount();

    pages.show(A);
    pages.press("last page");
    const last = api.requests[api.requests.length - 1];
    const text = pages.text();
    const back = pages.offers("first page");
    pages.unmount();

    expect(last).toBe(`contract/${A}/20/10000000`);
    expect(text).toContain("couldn't load public calls");
    expect(back).toBe(true);
  });
});
