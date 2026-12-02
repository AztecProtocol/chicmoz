import { type UiBlockTable } from "@chicmoz-pkg/types";
import { type ReactNode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FakeDocument, findAll } from "~/test-support/fake-dom";

// The first page's query as the table sees it: its rows, whether they are
// the previous page's placeholder, and when the query last answered.
const query = vi.hoisted(() => ({
  data: undefined as unknown,
  isPlaceholderData: false,
  dataUpdatedAt: 0,
}));

// react-dom reads `window` for the current event and the focused element;
// the arrival marks read the tab's visibility from `document`.
const doc = Object.assign(new FakeDocument(), { hidden: false });
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("document", doc);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({ className, children }: { className?: string; children: ReactNode }) =>
      createElement("a", { className }, children),
  };
});
// HashCell measures its font, which the fake DOM cannot.
vi.mock("~/components/common", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  HashCell: () => null,
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useLatestBlock: () => ({ data: undefined }),
  useBlocksByNativeStatus: () => ({ data: undefined }),
  useL2TipsHealth: () => ({ data: undefined }),
  usePaginatedTableBlocks: () => ({
    ...query,
    isPending: query.data === undefined,
  }),
  useChainInfo: () => ({ data: undefined }),
  useAverageFees: () => ({ data: undefined }),
  useAverageTxsPerBlock: () => ({ data: undefined }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { createRoot } = await import("react-dom/client");
const { BlocksPage } = await import("./index");

afterAll(() => {
  vi.unstubAllGlobals();
});

const blocks = (from: number, to: number): UiBlockTable[] =>
  Array.from({ length: from - to + 1 }, (_, i) => ({
    blockHash: `0x${(from - i).toString(16).padStart(64, "0")}`,
    height: BigInt(from - i),
    checkpointNumber: null,
    timestamp: 1795107396000,
    txEffectsLength: 1,
    nativeStatus: "proposed",
    orphan: false,
  }));

describe("BlocksPage's first page, mounted", () => {
  it.each([
    ["with nothing to show yet", undefined, false],
    ["over the page it is leaving", blocks(60, 41), true],
  ])(
    "is silent for one answer when it opens %s, then marks a new block",
    (_, data, isPlaceholderData) => {
      const container = doc.createElement("div");
      const root = createRoot(container as unknown as Element);
      const show = (view: Partial<typeof query>) => {
        Object.assign(query, view);
        act(() => root.render(<BlocksPage />));
        return findAll(container, (element) =>
          (element.getAttribute("class") ?? "").split(" ").includes("new"),
        ).map(
          (row) =>
            findAll(row, (element) => element.getAttribute("class") === "h")[0]
              ?.textContent,
        );
      };

      const seen = [
        show({ data, isPlaceholderData, dataUpdatedAt: 0 }),
        show({ data: blocks(100, 81), isPlaceholderData: false, dataUpdatedAt: 1 }),
        show({ data: blocks(101, 82), dataUpdatedAt: 2 }),
      ];
      act(() => root.unmount());

      expect(seen).toEqual([[], [], ["#101"]]);
    },
  );
});
