import { type ChicmozL2EpochSummary } from "@chicmoz-pkg/types";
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
      to,
      params,
      children,
    }: {
      to: string;
      params?: Record<string, string>;
      children: ReactNode;
    }) =>
      createElement(
        "a",
        {
          href: to.replace(
            /\$(\w+)/g,
            (_, name: string) => params?.[name] ?? "",
          ),
        },
        children,
      ),
  };
});
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useEpochs: (_from: bigint | undefined, limit: number) => {
    shown.limits.push(limit);
    return shown.query;
  },
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { EpochsPage } = await import("./index");
const { nextPageFrom } = await import("./paging");

const proof = (proverId: `0x${string}`, lastCheckpointNumber: bigint) => ({
  proverId,
  lastCheckpointNumber,
  l1BlockNumber: 100n,
  l1BlockHash: `0x${"59".repeat(32)}` as const,
  l1BlockTimestamp: 1795108524000,
  l1TransactionHash: `0x${"87".repeat(32)}` as const,
  isFinalized: true,
});

// `count` epochs of 4 slots and one single-block checkpoint each, numbered
// down from `top`.
const rows = (top: number, count: number): ChicmozL2EpochSummary[] =>
  Array.from({ length: count }, (_, i) => ({
    epochNumber: top - i,
    epochDuration: 4,
    firstSlot: (top - i) * 4,
    lastSlot: (top - i) * 4 + 3,
    ended: i > 0,
    status: "proposed",
    firstCheckpoint: BigInt(top - i),
    lastCheckpoint: BigInt(top - i),
    checkpointCount: 1,
    firstBlock: BigInt(top - i),
    lastBlock: BigInt(top - i),
    blockCount: 1,
    txCount: 0,
    firstBlockTimestamp: 1795107396000,
    lastBlockTimestamp: 1795107396000,
    proofs: [],
  }));

const render = (query: Record<string, unknown>) => {
  shown.query = {
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    ...query,
  };
  shown.limits = [];
  const html = renderToStaticMarkup(<EpochsPage />);
  return {
    numbers: [...html.matchAll(/href="\/epochs\/(\d+)"/g)].map(([, number]) =>
      Number(number),
    ),
    nextEnabled: html.includes('<button title="next page">'),
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    limits: shown.limits,
  };
};

describe("EpochsPage", () => {
  it("requests one row more than a page, lists the page and offers the next", () => {
    const page = render({ data: rows(100, 11) });

    expect(page.limits).toEqual([11]);
    expect(page.numbers).toEqual(rows(100, 10).map((r) => r.epochNumber));
    expect(page.nextEnabled).toBe(true);
    expect(page.text).toContain("# 100 400 – 403 1 1 0 proposed 0");
  });

  it("counts each prover of an epoch once, whatever the case of its address", () => {
    const [epoch] = rows(7, 1);
    const page = render({
      data: [
        {
          ...epoch,
          proofs: [
            proof(`0x${"ab".repeat(20)}`, 7n),
            proof(`0x${"AB".repeat(20)}`, 8n),
            proof(`0x${"cd".repeat(20)}`, 8n),
          ],
        },
      ],
    });

    expect(page.text).toContain("# 7 28 – 31 1 1 0 proposed 2");
  });

  it("offers no next page after exactly a page of rows, nor while the rows are the previous page's", () => {
    expect(render({ data: rows(10, 10) }).nextEnabled).toBe(false);
    expect(
      render({ data: rows(100, 11), isPlaceholderData: true }).nextEnabled,
    ).toBe(false);
  });

  it("starts the next page one below the last epoch shown, also across a gap before the extra row", () => {
    expect(nextPageFrom([...rows(100, 10), ...rows(80, 1)], false)).toBe(90n);
  });

  it("shows a failed load with a retry", () => {
    expect(render({ isError: true }).text).toContain("load epochs · retry");
  });

  it("shows an empty list as no epochs", () => {
    const page = render({ data: [] });

    expect(page.text).toContain("no epochs found");
    expect(page.nextEnabled).toBe(false);
  });
});
