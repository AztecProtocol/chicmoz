import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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
vi.mock("./version-selector", () => ({ VersionSelector: () => null }));

// How many primary links the viewport leaves visible, and its width, which
// answers each of the stylesheet's max-width queries on its own.
const viewport = vi.hoisted(() => ({ visible: Infinity, width: 1280 }));
vi.mock("~/hooks/use-media-query", () => ({
  useMediaQuery: (query: string) =>
    viewport.width <= Number(/max-width: (\d+)px/.exec(query)?.[1]),
}));
vi.mock("~/hooks/use-responsive-nav-items", () => ({
  useResponsiveNavItems: <T,>(items: T[]) => ({
    primaryVisible: items.slice(0, viewport.visible),
    primaryOverflow: items.slice(viewport.visible),
  }),
}));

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
    viewport.visible = Infinity;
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

  it("folds links from the right into the top of the menu, which then marks the page's section", () => {
    viewport.visible = 2;
    const html = renderToStaticMarkup(<TopBar active="epochs" />);

    expect(navOf(html)).toEqual(["/blocks", "/checkpoints"]);
    expect(menuLinksOf(html).slice(0, 3)).toEqual([
      "/epochs *",
      "/tx-effects",
      "/contracts",
    ]);
    expect(html).toContain('class="more-btn active on"');
  });

  it("on a health page marks the chain pill, adds a marked Health entry to the menu from 900 px down, and puts the search after the menu from 720 px down", () => {
    viewport.visible = Infinity;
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
