import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({ classes: [] as unknown[] }));

vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      className,
      children,
    }: {
      className?: string;
      children: ReactNode;
    }) => createElement("a", { className, href: "/internal" }, children),
  };
});
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useContractInstancesWithAztecScanNotes: () => ({ data: [] }),
  useVerifiedSourceContractClasses: () => ({ data: shown.classes }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");
vi.stubGlobal("location", { hash: "" });

const { EcosystemPage } = await import("./index");

const verifiedClass = (contractClassId: string, sourceCodeUrl: string) => ({
  contractClassId,
  version: 1,
  artifactContractName: "Token",
  sourceCodeUrl,
});

describe("EcosystemPage", () => {
  it("shows a verified class's source link only for an absolute http(s) address", () => {
    shown.classes = [
      verifiedClass(`0x${"01".repeat(32)}`, "https://github.com/example/token"),
      verifiedClass(`0x${"02".repeat(32)}`, "github.com/example/token"),
    ];
    const html = renderToStaticMarkup(<EcosystemPage />);

    expect(
      [...html.matchAll(/<(\w+)[^>]*class="src-link"[^>]*>/g)].map(
        ([element]) => element,
      ),
    ).toEqual([
      '<a href="https://github.com/example/token" class="src-link" target="_blank" rel="noopener noreferrer">',
    ]);
  });
});
