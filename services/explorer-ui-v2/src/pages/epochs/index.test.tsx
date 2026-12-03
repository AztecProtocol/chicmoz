import { type ChicmozL2EpochSummary } from "@chicmoz-pkg/types";
import { type ReactNode, type useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({
  // The list's answer by `from`, "newest" when unset.
  lists: {} as Record<string, Record<string, unknown>>,
  requests: [] as string[],
  view: { page: 0 } as { page: number; top?: bigint },
  firstEpoch: undefined as bigint | undefined,
}));

// The page a reader is on is the list's only state.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<{ useState: typeof useState }>();
  return {
    ...react,
    useState: (initial: unknown) =>
      typeof initial === "object" && initial !== null && "page" in initial
        ? [shown.view, () => undefined]
        : react.useState(initial),
  };
});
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
  useEpochs: (from: bigint | undefined, limit: number) => {
    const key = from?.toString() ?? "newest";
    shown.requests.push(`${key}/${limit}`);
    return shown.lists[key] ?? { isPending: true };
  },
  useFirstCheckpointEpoch: () => shown.firstEpoch,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { EpochsPage } = await import("./index");

const proof = (proverId: `0x${string}`, lastCheckpointNumber: bigint) => ({
  proverId,
  lastCheckpointNumber,
  l1BlockNumber: 100n,
  l1BlockHash: `0x${"59".repeat(32)}` as const,
  l1BlockTimestamp: 1795108524000,
  l1TransactionHash: `0x${"87".repeat(32)}` as const,
  isFinalized: true,
});

// Epochs of 4 slots and one single-block checkpoint each, of `numbers`.
const rows = (...numbers: number[]): ChicmozL2EpochSummary[] =>
  numbers.map((n, i) => ({
    epochNumber: n,
    epochDuration: 4,
    firstSlot: n * 4,
    lastSlot: n * 4 + 3,
    ended: i > 0,
    status: "proposed",
    firstCheckpoint: BigInt(n),
    lastCheckpoint: BigInt(n),
    checkpointCount: 1,
    firstBlock: BigInt(n),
    lastBlock: BigInt(n),
    blockCount: 1,
    txCount: 0,
    firstBlockTimestamp: 1795107396000,
    lastBlockTimestamp: 1795107396000,
    proofs: [],
  }));
const down = (top: number, count: number) =>
  Array.from({ length: count }, (_, i) => top - i);

const answered = (data: unknown) => ({
  data,
  isPending: false,
  isError: false,
});

// `firstEpoch` null: the first checkpoint's epoch is not known yet.
const render = (
  lists: Record<string, Record<string, unknown>>,
  view: { page: number; top?: bigint } = { page: 0 },
  firstEpoch: bigint | null = 0n,
) => {
  shown.lists = lists;
  shown.view = view;
  shown.requests = [];
  shown.firstEpoch = firstEpoch ?? undefined;
  const html = renderToStaticMarkup(<EpochsPage />);
  return {
    numbers: [...html.matchAll(/href="\/epochs\/(\d+)"/g)].map(([, number]) =>
      Number(number),
    ),
    placeholders: html.match(/skeleton-row/g)?.length ?? 0,
    html,
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    requests: [...new Set(shown.requests)],
  };
};

describe("EpochsPage", () => {
  it("numbers its pages from the newest epoch down to the first checkpoint's, and lists the first", () => {
    const page = render(
      { newest: answered(rows(...down(27, 10))) },
      { page: 0 },
      3n,
    );

    expect(page.text).toContain("page 1 of 3");
    expect(page.numbers).toEqual(down(27, 10));
    expect(page.text).toContain("# 27 108 – 111 1 1 0 proposed 0");
  });

  it("ends the last page at the first checkpoint's epoch", () => {
    const page = render(
      {
        newest: answered(rows(...down(27, 10))),
        "7": answered(rows(...down(7, 5))),
      },
      { page: 2, top: 27n },
      3n,
    );

    expect(page.requests).toEqual(["newest/10", "7/10"]);
    expect(page.numbers).toEqual([7, 6, 5, 4, 3]);
  });

  it("keeps a later page's numbers when a newer epoch arrives", () => {
    const page = render(
      {
        newest: answered(rows(...down(28, 10))),
        "7": answered(rows(...down(7, 5))),
      },
      { page: 2, top: 27n },
      3n,
    );

    expect(page.text).toContain("page 3 of 3");
    expect(page.requests).toEqual(["newest/10", "7/10"]);
    expect(page.numbers).toEqual([7, 6, 5, 4, 3]);
  });

  it("pages a list whose newest epoch lies below the first checkpoint's down to 0, from the newest", () => {
    const page = render(
      { newest: answered(rows(2, 1, 0)) },
      { page: 3, top: 2n },
      5n,
    );

    expect(page.text).toContain("Epochs · page 1 ");
    expect(page.requests).toEqual(["newest/10"]);
    expect(page.numbers).toEqual([2, 1, 0]);
  });

  it("shows placeholder rows and no page count until the first checkpoint's epoch is known", () => {
    const page = render(
      { newest: answered(rows(...down(19, 10))) },
      { page: 0 },
      null,
    );

    expect([page.numbers, page.placeholders]).toEqual([[], 10]);
    expect(page.text).not.toContain(" of ");
  });

  it("keeps an epoch with no stored checkpoint in its place, as a row that links nowhere", () => {
    const page = render({ newest: answered(rows(12, 10, 9)) });

    expect(page.numbers).toEqual([12, 10, 9]);
    expect(page.text).toContain(
      "# 11 no checkpoint of this epoch is stored # 10",
    );
  });

  it("counts each prover of an epoch once, whatever the case of its address", () => {
    const [epoch] = rows(7);
    const page = render({
      newest: answered([
        {
          ...epoch,
          proofs: [
            proof(`0x${"ab".repeat(20)}`, 7n),
            proof(`0x${"AB".repeat(20)}`, 8n),
            proof(`0x${"cd".repeat(20)}`, 8n),
          ],
        },
      ]),
    });

    expect(page.text).toContain("# 7 28 – 31 1 1 0 proposed 2");
  });

  it("adds a proof lag column, each epoch's first full proof against its close, short, with the full phrase hidden and on hover, once the API gives the close", () => {
    const [inProgress, after, before] = rows(8, 7, 6);
    const close = { slotDuration: 72, endTimestamp: 1795108392000 };
    const lists = {
      newest: answered([
        { ...inProgress, ...close, endTimestamp: 1795108680000 },
        { ...after, ...close, fullProofTimestamp: 1795108524000 },
        { ...before, ...close, fullProofTimestamp: 1795108352000 },
      ]),
    };
    const page = render(lists);
    const lagCell = (short: string, full: string) =>
      `<span class="num"><span aria-hidden="true" title="${full}">${short}</span><span class="sr-only">${full}</span></span>`;

    expect(page.text).toContain("Provers Proof lag");
    expect(page.text).toContain("# 8 32 – 35 1 1 0 proposed 0 — # 7");
    expect(page.html).toContain(
      lagCell("+2m 12s", "2m 12s after close · 1 slot"),
    );
    expect(page.html).toContain(
      lagCell("−40s", "40s before close · 0 slots"),
    );
    expect(render({ newest: answered(rows(8, 7)) }).text).not.toContain(
      "Proof lag",
    );
  });

  it("shows a failed load with a retry", () => {
    expect(
      render({ newest: { isPending: false, isError: true } }).text,
    ).toContain("load epochs · retry");
  });

  it("shows an empty list as no epochs", () => {
    expect(render({ newest: answered([]) }).text).toContain("no epochs found");
  });
});
