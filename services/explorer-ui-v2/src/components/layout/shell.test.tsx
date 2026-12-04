import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      to,
      className,
      children,
    }: {
      to: string;
      className?: string;
      children: ReactNode;
    }) => createElement("a", { href: to, className }, children),
  };
});
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "system", setTheme: () => undefined }),
}));
vi.mock("~/hooks/use-chain-health", () => ({
  useChainHealth: () => ({ label: "live", dotClass: "dot", reason: "" }),
}));
vi.mock("~/api", () => ({ searchL2Api: {} }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Shell", () => {
  it.each([
    [
      "one version per network",
      "v6",
      "Mainnet|https://aztecscan.xyz|v6|canonical,Testnet|https://testnet.aztecscan.xyz|v6|canonical",
    ],
    [
      "a previous version of this network",
      "v5",
      "Mainnet|https://aztecscan.xyz|v6|canonical,Testnet|https://testnet.aztecscan.xyz|v6|canonical,Testnet|https://v5.testnet.aztecscan.xyz|v5|live",
    ],
  ])(
    "shows the network picker and no version label, picker or banner on a build listing %s",
    async (_case, version, deployments) => {
      vi.resetModules();
      vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
      vi.stubEnv("VITE_NETWORK_VERSION", version);
      vi.stubEnv("VITE_CHICMOZ_ALL_UI_URLS", deployments);
      vi.stubEnv("VITE_CHICMOZ_V5_RETIRED_NOTICE", "false");
      const { Shell } = await import("./shell");
      const { TopBar } = await import("./top-bar");
      const bar = renderToStaticMarkup(<TopBar />);
      const shell = renderToStaticMarkup(
        <Shell>
          <main id="page" />
        </Shell>,
      );

      expect(bar).toContain(
        '<button type="button" class="brand-env network-trigger" aria-label="Select Aztec network" aria-haspopup="menu" aria-expanded="false"><span>TESTNET</span>',
      );
      expect(bar).not.toMatch(/version|>v\d+</i);
      // Nothing renders between the top bar and the page.
      expect(shell).toContain(`<div class="shell">${bar}<main id="page"></main>`);
    },
  );
});
