import { type UiBlockTable } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({ blocks: [] as unknown[] }));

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
  useLatestBlock: () => ({ data: undefined }),
  useBlocksByNativeStatus: () => ({ data: undefined }),
  useL2TipsHealth: () => ({ data: undefined }),
  usePaginatedTableBlocks: () => ({ data: shown.blocks, isPending: false }),
  useChainInfo: () => ({ data: undefined }),
  useAverageFees: () => ({ data: undefined }),
  useAverageTxsPerBlock: () => ({ data: undefined }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { BlocksPage } = await import("./index");

const row = (
  height: bigint,
  checkpointNumber: bigint | null,
  orphan = false,
): UiBlockTable => ({
  blockHash: `0x${height.toString(16).padStart(64, "0")}`,
  height,
  checkpointNumber,
  timestamp: 1795107396000,
  txEffectsLength: 1,
  nativeStatus: "proposed",
  orphan,
});

describe("BlocksPage", () => {
  it("shows each block's checkpoint number after its hash, and a dash for a block without one", () => {
    shown.blocks = [
      row(46973n, 33600n),
      row(46972n, 33600n, true),
      row(12n, null),
    ];
    const html = renderToStaticMarkup(<BlocksPage />);

    expect(html).toContain(
      '<div>Hash</div><div class="right">Checkpoint</div>',
    );
    expect(
      [
        ...html.matchAll(
          /<span class="h"><span class="pfx">#<\/span>([\d,]+)<\/span><span class="hash"[^>]*>[^<]*<\/span><span class="num">([^<]*)<\/span>/g,
        ),
      ].map(([, height, checkpoint]) => [height, checkpoint]),
    ).toEqual([
      ["46,973", "#33,600"],
      ["46,972", "#33,600"],
      ["12", "—"],
    ]);
  });

  it("opens an orphaned block by its hash, since its height opens the block now on the chain there", () => {
    const canonical = row(46973n, 33600n);
    const orphaned = row(46972n, 33600n, true);
    shown.blocks = [canonical, orphaned];
    const html = renderToStaticMarkup(<BlocksPage />);

    expect(
      [...html.matchAll(/<a href="([^"]*)"/g)].map(([, href]) => href),
    ).toEqual(["/blocks/46973", `/blocks/${orphaned.blockHash}`]);
  });
});
