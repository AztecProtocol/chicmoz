import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";
import { type ReactNode, type useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({
  // The list's answer by `from`, "newest" when unset.
  lists: {} as Record<string, Record<string, unknown>>,
  requests: [] as string[],
  page: 0,
}));

// The page a reader is on is the list's only state.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<{ useState: typeof useState }>();
  return {
    ...react,
    useState: (initial: unknown) =>
      typeof initial === "object" && initial !== null && "page" in initial
        ? [{ page: shown.page }, () => undefined]
        : react.useState(initial),
  };
});
vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      params,
      children,
    }: {
      params?: Record<string, string>;
      children: ReactNode;
    }) =>
      createElement(
        "a",
        { href: `/checkpoints/${params?.checkpointNumber}` },
        children,
      ),
  };
});
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useCheckpoints: (from: bigint | undefined, limit: number) => {
    const key = from?.toString() ?? "newest";
    shown.requests.push(`${key}/${limit}`);
    return shown.lists[key] ?? { isPending: true };
  },
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { CheckpointsPage } = await import("./index");

// Single-block checkpoints of `numbers`, as the API lists them.
const rows = (...numbers: number[]): ChicmozL2CheckpointSummary[] =>
  numbers.map((n) => ({
    checkpointNumber: BigInt(n),
    slot: n,
    epoch: null,
    status: "proposed",
    firstBlock: BigInt(n),
    lastBlock: BigInt(n),
    blockCount: 1,
    archiveRoot: null,
    proposedOnL1: null,
  }));
const down = (top: number, count: number) =>
  Array.from({ length: count }, (_, i) => top - i);

const answered = (data: unknown) => ({
  data,
  isPending: false,
  isError: false,
});

const render = (lists: Record<string, Record<string, unknown>>, page = 0) => {
  shown.lists = lists;
  shown.page = page;
  shown.requests = [];
  const html = renderToStaticMarkup(<CheckpointsPage />);
  return {
    numbers: [...html.matchAll(/href="\/checkpoints\/(\d+)"/g)].map(
      ([, number]) => Number(number),
    ),
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    requests: [...new Set(shown.requests)],
  };
};

describe("CheckpointsPage", () => {
  it("numbers its pages from the newest checkpoint down to checkpoint 1", () => {
    const page = render({ newest: answered(rows(...down(45, 20))) });

    expect(page.text).toContain("page 1 of 3");
    expect(page.numbers).toEqual(down(45, 20));
    expect(page.requests).toEqual(["newest/20"]);
  });

  it("requests a later page by its own highest number and lists that page's numbers", () => {
    const page = render(
      {
        newest: answered(rows(...down(45, 20))),
        "5": answered(rows(...down(5, 5))),
      },
      2,
    );

    expect(page.requests).toEqual(["newest/20", "5/20"]);
    expect(page.numbers).toEqual([5, 4, 3, 2, 1]);
    expect(page.text).toContain("page 3 of 3");
  });

  it("keeps a number the list does not hold in its place, as a row that links nowhere", () => {
    // The API fills a page from below a gap: 25 belongs to the next page.
    const listed = [...down(45, 5), ...down(39, 14), 25];
    const page = render({ newest: answered(rows(...listed)) });

    expect(page.numbers).toEqual(listed.slice(0, 19));
    expect(page.text).toContain(
      "# 41 #41 – #41 1 41 — proposed not on L1 yet # 40 no stored block carries this checkpoint number # 39",
    );
  });

  it("shows a failed page turn as the error, with no rows", () => {
    const page = render(
      {
        newest: answered(rows(...down(45, 20))),
        "25": { isPending: false, isError: true },
      },
      1,
    );

    expect(page.numbers).toEqual([]);
    expect(page.text).toContain("load checkpoints · retry");
  });

  it("shows an empty list as no checkpoints", () => {
    expect(render({ newest: answered([]) }).text).toContain(
      "no checkpoints found",
    );
  });
});
