import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({ children }: { children: ReactNode }) =>
      createElement("a", { href: "/internal" }, children),
  };
});

// Testnet settles on Sepolia, which has an Etherscan.
vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const {
  AddressEtherscanLink,
  DashtecAddressLink,
  EtherscanResourceLink,
  ExternalAnchor,
  ProposalAddressLink,
  TokenEtherscanLink,
  TxEtherscanLink,
} = await import("./index");

const HASH = `0x${"ab".repeat(32)}`;
const ADDRESS = `0x${"cd".repeat(20)}`;
const ICON = "lucide-external-link ext";

describe("external links", () => {
  it.each([
    ["an address", <AddressEtherscanLink key="a" address={ADDRESS} />],
    ["a transaction", <TxEtherscanLink key="t" txHash={HASH} eventLog />],
    [
      "an L1 block",
      <EtherscanResourceLink
        key="b"
        content="#12"
        address="12"
        resource="block"
      />,
    ],
    ["a sequencer", <DashtecAddressLink key="d" address={ADDRESS} />],
  ])(
    "open %s in a new tab with the icon, the visible text as their name",
    (_, link) => {
      const html = renderToStaticMarkup(link);

      expect(html).toContain('target="_blank" rel="noopener noreferrer"');
      expect(html).toContain(ICON);
      expect(html).not.toContain("aria-label");
    },
  );

  it("leave the icon off a token symbol after an amount", () => {
    const html = renderToStaticMarkup(
      <TokenEtherscanLink symbol="FJ" address={ADDRESS} className="u" />,
    );

    expect(html).toContain('target="_blank"');
    expect(html).not.toContain(ICON);
  });

  it.each([
    "javascript:void(0)",
    "data:text/html,x",
    "/blocks/1",
    "example.com",
  ])("take only absolute http(s) addresses: %j is plain text", (href) => {
    expect(
      renderToStaticMarkup(
        <ExternalAnchor href={href} className="c">
          text
        </ExternalAnchor>,
      ),
    ).toBe('<span class="c">text</span>');
  });

  it("take an absolute http(s) address as a link", () => {
    expect(
      renderToStaticMarkup(
        <ExternalAnchor href="http://example.com/a?b=1">text</ExternalAnchor>,
      ),
    ).toMatch(
      /^<a href="http:\/\/example.com\/a\?b=1" target="_blank" rel="noopener noreferrer">text<svg/,
    );
  });

  it("carry no icon when they stay on the site", () => {
    expect(
      renderToStaticMarkup(
        <ProposalAddressLink content="0xab…cd" payloadAddress={ADDRESS} />,
      ),
    ).toBe('<a href="/internal">0xab…cd</a>');
  });
});

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : [];
  });

describe("the UI's links", () => {
  const root = join(import.meta.dirname, "../..");
  const files = sources(root).map((path) => ({
    path: relative(root, path),
    text: readFileSync(path, "utf8"),
  }));

  it("open a new tab only through ExternalAnchor", () => {
    expect(
      files
        .filter(({ text }) => text.includes('target="_blank"'))
        .map(({ path }) => path),
    ).toEqual(["components/common/external-anchor.tsx"]);
  });

  it("draw no external arrow by hand", () => {
    expect(
      files.filter(({ text }) => text.includes("↗")).map(({ path }) => path),
    ).toEqual([]);
  });
});
