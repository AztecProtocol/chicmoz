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
  it("offers the network picker and no version label, picker or banner, whatever versions the build lists", async () => {
    vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
    vi.stubEnv("VITE_NETWORK_VERSION", "v5");
    vi.stubEnv(
      "VITE_CHICMOZ_ALL_UI_URLS",
      [
        "Mainnet|https://aztecscan.xyz|v6|canonical",
        "Testnet|https://testnet.aztecscan.xyz|v6|canonical",
        "Testnet|https://v5.testnet.aztecscan.xyz|v5|live",
      ].join(","),
    );
    const { Shell } = await import("./shell");
    const html = renderToStaticMarkup(<Shell>page</Shell>);

    expect(html).toContain('aria-label="Select Aztec network"');
    expect(html).toContain("<span>TESTNET</span>");
    expect(html).not.toMatch(/>v\d+<|version-|Aztec version|role="status"/);
  });
});
