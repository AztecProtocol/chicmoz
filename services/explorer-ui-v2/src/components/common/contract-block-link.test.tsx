import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ContractBlockLink } from "./contract-block-link";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    params,
  }: {
    children: ReactNode;
    params?: Record<string, string>;
  }) => <a href={Object.values(params ?? {}).join("/")}>{children}</a>,
}));

describe("ContractBlockLink", () => {
  it("names a block it has no height for by its shortened hash, and opens it by hash", () => {
    const hash = `0x${"ab".repeat(16)}${"cd".repeat(16)}`;

    expect(renderToStaticMarkup(<ContractBlockLink blockHash={hash} />)).toBe(
      `<a href="${hash}">0xabababab…cdcdcdcd</a>`,
    );
  });
});
