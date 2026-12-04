import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type * as NavItems from "~/hooks/use-responsive-nav-items";

// A static render cannot click the More button, so the menu starts open.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  return {
    ...actual,
    useState: ((initial: unknown) =>
      actual.useState(
        initial === false ? true : initial,
      )) as typeof actual.useState,
  };
});
vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      to,
      className,
      role,
      children,
      "aria-label": ariaLabel,
    }: {
      to: string;
      className?: string;
      role?: string;
      children: React.ReactNode;
      "aria-label"?: string;
    }) =>
      createElement(
        "a",
        { href: to, className, role, "aria-label": ariaLabel },
        children,
      ),
  };
});
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "system", setTheme: () => undefined }),
}));
vi.mock("~/hooks/use-chain-health", () => ({
  useChainHealth: () => ({ label: "live", dotClass: "dot", reason: "" }),
}));
vi.mock("~/api", () => ({ searchL2Api: {} }));
vi.mock("./network-selector", () => ({ NetworkSelector: () => null }));

// The viewport's width, which answers each of the stylesheet's max-width
// queries on its own and picks the links shown through the bar's breakpoints.
const viewport = vi.hoisted(() => ({ width: 1280 }));
vi.mock("~/hooks/use-media-query", () => ({
  useMediaQuery: (query: string) =>
    viewport.width <= Number(/max-width: (\d+)px/.exec(query)?.[1]),
}));
vi.mock("~/hooks/use-responsive-nav-items", async (importOriginal) => {
  const actual = await importOriginal<typeof NavItems>();
  return {
    ...actual,
    useResponsiveNavItems: <T extends NavItems.FoldableItem>(
      items: T[],
      breakpoints: NavItems.ResponsiveBreakpoint[],
    ) =>
      actual.splitByFoldOrder(
        items,
        actual.visibleCountAt(viewport.width, items.length, breakpoints),
      ),
  };
});

const { TopBar } = await import("./top-bar");

const navOf = (html: string) =>
  [
    ...(html.match(/<nav class="topnav">(.*?)<\/nav>/)?.[1] ?? "").matchAll(
      /<a href="([^"]+)"( class="active")?/g,
    ),
  ].map(([, href, active]) => `${href}${active ? " *" : ""}`);
const menuLinksOf = (html: string) =>
  [...html.matchAll(/<a href="([^"]+)" class="dd-link( active)?"/g)].map(
    ([, href, active]) => `${href}${active ? " *" : ""}`,
  );

describe("TopBar", () => {
  it("lists the chain in order, links home from the logo, and marks a detail page's section", () => {
    const html = renderToStaticMarkup(<TopBar active="checkpoints" />);

    expect(html).toContain(
      '<a href="/" class="brand" aria-label="Aztec-Scan home">',
    );
    expect(navOf(html)).toEqual([
      "/blocks",
      "/checkpoints *",
      "/epochs",
      "/tx-effects",
      "/contracts",
    ]);
    expect(menuLinksOf(html)).toEqual([
      "/ecosystem",
      "/validators",
      "/l1/contract-events",
      "/governance",
      "/fee-recipients",
    ]);
    expect(html).toContain('class="more-btn on"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toMatch(/role="menu|aria-haspopup/);
  });

  it("folds the least used links first, keeps list order in the bar and the menu, and marks the menu for a page whose link folded", () => {
    const at = (width: number) => {
      viewport.width = width;
      const html = renderToStaticMarkup(<TopBar active="epochs" />);
      const nav = navOf(html);
      return {
        nav,
        folded: menuLinksOf(html).slice(0, 5 - nav.length),
        moreMarked: html.includes('class="more-btn active on"'),
      };
    };
    const seen = [1280, 1100, 1024, 768, 406, 365].map(at);
    viewport.width = 1280;

    expect(seen).toEqual([
      {
        nav: ["/blocks", "/checkpoints", "/epochs *", "/tx-effects", "/contracts"],
        folded: [],
        moreMarked: false,
      },
      {
        nav: ["/blocks", "/checkpoints", "/tx-effects", "/contracts"],
        folded: ["/epochs *"],
        moreMarked: true,
      },
      {
        nav: ["/blocks", "/tx-effects", "/contracts"],
        folded: ["/checkpoints", "/epochs *"],
        moreMarked: true,
      },
      {
        nav: ["/blocks", "/tx-effects"],
        folded: ["/checkpoints", "/epochs *", "/contracts"],
        moreMarked: true,
      },
      {
        nav: ["/blocks"],
        folded: ["/checkpoints", "/epochs *", "/tx-effects", "/contracts"],
        moreMarked: true,
      },
      {
        nav: [],
        folded: ["/blocks", "/checkpoints", "/epochs *", "/tx-effects", "/contracts"],
        moreMarked: true,
      },
    ]);
  });

  it("shows one more link just above each breakpoint than at it", () => {
    const expected = [
      [365, 0],
      [366, 1],
      [406, 1],
      [407, 2],
      [924, 2],
      [925, 3],
      [1035, 3],
      [1036, 4],
      [1129, 4],
      [1130, 5],
    ];
    const seen = expected.map(([width]) => {
      viewport.width = width;
      return [width, navOf(renderToStaticMarkup(<TopBar />)).length];
    });
    viewport.width = 1280;

    expect(seen).toEqual(expected);
  });

  it("on a health page marks the chain pill, adds a marked Health entry to the menu from 900 px down, and puts the search after the menu from 720 px down", () => {
    const at = (width: number) => {
      viewport.width = width;
      const html = renderToStaticMarkup(<TopBar active="health" />);
      return {
        pill: /<a href="\/health" class="chainpill +active"/.test(html),
        entry: menuLinksOf(html).includes("/health *"),
        moreMarked: html.includes('class="more-btn active on"'),
        // Drawn on a row of its own below, so it follows the menu for focus too.
        searchAfterMenu:
          html.indexOf('class="search"') > html.indexOf('class="more-menu"'),
      };
    };
    const seen = [901, 900, 721, 720].map(at);
    viewport.width = 1280;

    const pillOnly = { pill: true, entry: false, moreMarked: false };
    const withEntry = { pill: true, entry: true, moreMarked: true };
    expect(seen).toEqual([
      { ...pillOnly, searchAfterMenu: false },
      { ...withEntry, searchAfterMenu: false },
      { ...withEntry, searchAfterMenu: false },
      { ...withEntry, searchAfterMenu: true },
    ]);
  });
});
