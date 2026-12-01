import { type ChicmozL2CheckpointSummary } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({
  query: {} as Record<string, unknown>,
  limits: [] as number[],
}));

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
  useCheckpoints: (_from: bigint | undefined, limit: number) => {
    shown.limits.push(limit);
    return shown.query;
  },
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { CheckpointsPage } = await import("./index");
const { nextPageFrom, turnPage } = await import("./paging");

// `count` single-block checkpoints, numbered down from `top`.
const rows = (top: number, count: number): ChicmozL2CheckpointSummary[] =>
  Array.from({ length: count }, (_, i) => ({
    checkpointNumber: BigInt(top - i),
    slot: top - i,
    epoch: null,
    status: "proposed",
    firstBlock: BigInt(top - i),
    lastBlock: BigInt(top - i),
    blockCount: 1,
    archiveRoot: null,
    proposedOnL1: null,
  }));

const render = (query: Record<string, unknown>) => {
  shown.query = {
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    ...query,
  };
  shown.limits = [];
  const html = renderToStaticMarkup(<CheckpointsPage />);
  return {
    numbers: [...html.matchAll(/href="\/checkpoints\/(\d+)"/g)].map(
      ([, number]) => Number(number),
    ),
    nextEnabled: html.includes('<button title="next page">'),
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    limits: shown.limits,
  };
};

describe("CheckpointsPage", () => {
  it("requests one row more than a page, lists the page and offers the next", () => {
    const page = render({ data: rows(100, 21) });

    expect(page.limits).toEqual([21]);
    expect(page.numbers).toEqual(
      rows(100, 20).map((r) => Number(r.checkpointNumber)),
    );
    expect(page.nextEnabled).toBe(true);
  });

  it("offers no next page after exactly a page of rows, nor while the rows are the previous page's", () => {
    expect(render({ data: rows(20, 20) }).nextEnabled).toBe(false);
    expect(
      render({ data: rows(100, 21), isPlaceholderData: true }).nextEnabled,
    ).toBe(false);
  });

  it("starts the next page one below the last row shown, also across a gap before the extra row", () => {
    expect(nextPageFrom([...rows(100, 20), ...rows(79, 1)], false)).toBe(80n);
  });

  it("pushes the next page's cursor on Next, and none for a click while that page loads", () => {
    const first = rows(100, 21);
    let froms = turnPage([undefined], 1, nextPageFrom(first, false));
    expect(froms).toEqual([undefined, 80n]);

    // Page 2 is loading, so the rows are still page 1's, as placeholder data.
    froms = turnPage(froms, 2, nextPageFrom(first, true));
    expect(froms).toEqual([undefined, 80n]);

    froms = turnPage(froms, 2, nextPageFrom(rows(80, 21), false));
    expect(froms).toEqual([undefined, 80n, 60n]);
  });

  it("shows a failed load with a retry", () => {
    expect(render({ isError: true }).text).toContain(
      "load checkpoints · retry",
    );
  });

  it("shows a failed refetch of an empty page with a retry", () => {
    expect(render({ data: [], isError: true }).text).toContain(
      "load checkpoints · retry",
    );
  });

  it("shows an empty list as no checkpoints", () => {
    const page = render({ data: [] });

    expect(page.text).toContain("no checkpoints found");
    expect(page.nextEnabled).toBe(false);
  });
});
