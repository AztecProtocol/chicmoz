import { type ChicmozSearchResults } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({
  q: "",
  results: undefined as unknown,
}));

vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    useSearch: () => ({ q: shown.q }),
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
  useSearch: () => ({
    data: { searchPhrase: shown.q, results: shown.results },
    isLoading: false,
    isError: false,
  }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { SearchResultsPage } = await import("./index");
const { getSingleSearchDestination } = await import("~/lib/search-results");

const NONE: ChicmozSearchResults["results"] = {
  blocks: [],
  txEffects: [],
  droppedTx: [],
  pendingTx: [],
  registeredContractClasses: [],
  contractInstances: [],
  validators: [],
  accounts: [],
  checkpoints: [],
  epochs: [],
};
const hash = (byte: string) => `0x${byte.repeat(32)}` as const;

describe("SearchResultsPage", () => {
  it("shows what can be searched, and no result count, for an empty query", () => {
    shown.q = "";
    shown.results = NONE;
    const html = renderToStaticMarkup(<SearchResultsPage />);

    expect(html).toContain("What you can search");
    expect(html).toContain("block height · slot · checkpoint · epoch");
    expect(html).not.toContain("0 results");
  });

  it("groups a number's matches as a block height, a slot, a checkpoint and an epoch, each linking to its page", () => {
    shown.q = "1100";
    shown.results = {
      ...NONE,
      blocks: [
        { hash: hash("aa"), blockNumber: 1100, slotNumber: 1300 },
        { hash: hash("bb"), blockNumber: 900, slotNumber: 1100 },
        { hash: hash("cc"), blockNumber: 901, slotNumber: 1100 },
      ],
      checkpoints: [{ checkpointNumber: 1100n }],
      epochs: [{ epochNumber: 1100 }],
    };
    const text = renderToStaticMarkup(<SearchResultsPage />);
    const groups = text
      .split('class="panel search-results-panel"')
      .slice(1)
      .map((group) => [
        group.match(/<h3>([^<]+)/)?.[1],
        [...group.matchAll(/href="([^"]+)"/g)].map(([, href]) => href),
      ]);

    expect(groups).toEqual([
      ["As a block height", ["/blocks/1100"]],
      ["As a slot", ["/blocks/900", "/blocks/901"]],
      ["As a checkpoint", ["/checkpoints/1100"]],
      ["As an epoch", ["/epochs/1100"]],
    ]);
    expect(text).toContain("5 results");
    expect(text).not.toContain("→");
  });

  it("opens the page of a single match, but not of a number that matches more than one kind", () => {
    const destination = (results: Partial<ChicmozSearchResults["results"]>) =>
      getSingleSearchDestination({
        searchPhrase: "7",
        results: { ...NONE, ...results },
      })?.href;
    const block = { hash: hash("aa"), blockNumber: 7, slotNumber: 9 };

    expect(destination({ checkpoints: [{ checkpointNumber: 7n }] })).toBe(
      "/checkpoints/7",
    );
    expect(destination({ epochs: [{ epochNumber: 7 }] })).toBe("/epochs/7");
    expect(destination({ blocks: [block] })).toBe("/blocks/7");
    expect(
      destination({ blocks: [block], checkpoints: [{ checkpointNumber: 7n }] }),
    ).toBeUndefined();
  });

  // An orphaned block shares its height with the canonical block there.
  it("opens and links a block a hash matched by that hash, not by its height", () => {
    const block = { hash: hash("aa"), blockNumber: 7, slotNumber: 9 };
    const results = { ...NONE, blocks: [block] };

    expect(
      getSingleSearchDestination({ searchPhrase: block.hash, results })?.href,
    ).toBe(`/blocks/${block.hash}`);

    shown.q = block.hash;
    shown.results = { ...results, txEffects: [{ txHash: hash("bb") }] };
    const html = renderToStaticMarkup(<SearchResultsPage />);
    expect(html).toContain(`href="/blocks/${block.hash}"`);
    expect(html).not.toContain('href="/blocks/7"');
  });
});
