import {
  RouterProvider,
  createMemoryHistory,
  createRouter,
} from "@tanstack/react-router";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const requested = vi.hoisted(() => ({ queries: [] as string[] }));

vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useSearch: (query: string, enabled: boolean) => {
    if (enabled) {
      requested.queries.push(query);
    }
    return { data: undefined, isLoading: enabled, isError: false };
  },
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { routeTree } = await import("~/routeTree.gen");
const { parseSearch, stringifySearch } = await import(
  "~/providers/router-search"
);

/** The query the page searches for at `url`, through the app's routes and search parsing. */
const searchedAt = async (url: string) => {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [url] }),
    parseSearch,
    stringifySearch,
  });
  await router.load();
  requested.queries = [];
  const html = renderToStaticMarkup(<RouterProvider router={router} />);
  return {
    queries: requested.queries,
    title: html.match(/<h1 class="search-query-title">([^<]*)</)?.[1],
  };
};

describe("SearchResultsPage query", () => {
  it.each([
    "0",
    "9007199254740993",
    "1000000000000000000000",
    "true",
    "null",
    "0x0e41",
  ])("searches for the typed text %j", async (q) => {
    expect(await searchedAt(`/search?q=${encodeURIComponent(q)}`)).toEqual({
      queries: [q],
      title: q,
    });
  });

  it("searches for nothing without a query", async () => {
    expect(await searchedAt("/search")).toEqual({
      queries: [],
      title: "empty query",
    });
  });
});
