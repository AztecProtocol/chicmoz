import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const PAYLOAD = `0x${"5a".repeat(20)}`;

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ payloadAddress: PAYLOAD }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  // A proposal list that holds another payload's proposal.
  useGovernanceProposals: () => ({
    data: [{ proposalId: "1", payloadAddress: `0x${"11".repeat(20)}` }],
    isLoading: false,
  }),
  useGovernanceProposal: () => ({ data: undefined }),
  useGovernanceProposalVotes: () => ({ data: undefined, isLoading: false }),
  useGovernanceProposalSignals: () => ({ data: undefined, isLoading: false }),
  useChainInfo: () => ({ data: undefined }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { GovernanceProposalDetailPage } = await import("./index");

describe("GovernanceProposalDetailPage", () => {
  it("names the payload it was asked for when no proposal has it", () => {
    expect(renderToStaticMarkup(<GovernanceProposalDetailPage />)).toContain(
      "no governance proposal with payload 0x5a5a5a…5a5a5a",
    );
  });
});
