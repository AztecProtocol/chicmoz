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

// How many primary links the viewport leaves visible, and whether it is narrow
// enough for the stylesheet to hide the chain pill and wrap the bar.
const viewport = vi.hoisted(() => ({ visible: Infinity, narrow: false }));
vi.mock("~/hooks/use-media-query", () => ({
  useMediaQuery: () => viewport.narrow,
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

  it("marks the chain pill on a health page, or the menu's Health entry while the bar is narrow", () => {
    viewport.visible = Infinity;
    const wide = renderToStaticMarkup(<TopBar active="health" />);
    expect(wide).toMatch(/<a href="\/health" class="chainpill +active"/);
    expect(menuLinksOf(wide)).not.toContain("/health *");
    expect(wide).toContain('class="more-btn on"');

    viewport.narrow = true;
    const narrow = renderToStaticMarkup(<TopBar active="health" />);
    viewport.narrow = false;
    expect(menuLinksOf(narrow)).toContain("/health *");
    expect(narrow).toContain('class="more-btn active on"');
    // Drawn on a row of its own below, so it follows the menu for focus too.
    expect(narrow.indexOf('class="search"')).toBeGreaterThan(
      narrow.indexOf('class="more-menu"'),
    );
    expect(wide.indexOf('class="search"')).toBeLessThan(
      wide.indexOf('class="more-menu"'),
    );
  });
});
