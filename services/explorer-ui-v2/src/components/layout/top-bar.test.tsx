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
    }: {
      to: string;
      className?: string;
      role?: string;
      children: React.ReactNode;
    }) => createElement("a", { href: to, className, role }, children),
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

const { TopBar } = await import("./top-bar");

describe("TopBar", () => {
  it("lists Checkpoints under More and marks it on a checkpoint page", () => {
    const html = renderToStaticMarkup(<TopBar active="checkpoints" />);

    expect(html).toContain('class="more-btn active on"');
    expect(html).toContain(
      '<a href="/checkpoints" class="dd-link active" role="menuitem">Checkpoints</a>',
    );
    expect(html).not.toMatch(/class="topnav">[^]*Checkpoints[^]*<\/nav>/);
  });

  it("lists Epochs right after Checkpoints under More and marks it on an epoch page", () => {
    const html = renderToStaticMarkup(<TopBar active="epochs" />);

    expect(html).toContain(
      '<a href="/checkpoints" class="dd-link" role="menuitem">Checkpoints</a><a href="/epochs" class="dd-link active" role="menuitem">Epochs</a>',
    );
  });
});
