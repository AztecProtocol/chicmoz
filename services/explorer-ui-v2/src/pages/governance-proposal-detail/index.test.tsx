import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const PAYLOAD = `0x${"5a".repeat(20)}`;
const shown = vi.hoisted(() => ({
  proposals: undefined as unknown,
}));
// Proposals that all hold another payload.
const others = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    proposalId: String(i),
    payloadAddress: `0x${"11".repeat(20)}`,
  }));

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ payloadAddress: PAYLOAD }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  useGovernanceProposals: () => shown.proposals,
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

const renderWith = (proposals: unknown) => {
  shown.proposals = proposals;
  onTestFinished(() => {
    shown.proposals = undefined;
  });
  return renderToStaticMarkup(<GovernanceProposalDetailPage />);
};

describe("GovernanceProposalDetailPage", () => {
  it.each([
    [
      "names the payload it was asked for when the list holds every proposal",
      1,
      "",
    ],
    [
      "says it searched only the latest proposals when the list is full",
      100,
      " among the latest 100",
    ],
  ])("%s", (_, count, scope) => {
    expect(
      renderWith({ data: others(count), isLoading: false, isError: false }),
    ).toContain(`no governance proposal with payload 0x5a5a5a…5a5a5a${scope}<`);
  });

  it("says the proposals could not be loaded, not that the payload has none", () => {
    const html = renderWith({
      data: undefined,
      isLoading: false,
      isError: true,
    });
    expect(html).toContain("couldn&#x27;t load governance proposals");
    expect(html).not.toContain("no governance proposal");
  });

  it("waits, rather than naming an absence, while no list has come back and none is being fetched", () => {
    // A query paused offline with nothing cached.
    const html = renderWith({
      data: undefined,
      isPending: true,
      isLoading: false,
      isFetching: false,
      fetchStatus: "paused",
      isError: false,
    });
    expect(html).toContain("loading governance proposals…");
    expect(html).not.toContain("no governance proposal");
  });
});
