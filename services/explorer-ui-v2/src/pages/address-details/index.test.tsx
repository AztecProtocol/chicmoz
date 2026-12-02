import {
  type PublicCallRequest,
  type PublicCallRequestsSummary,
} from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const ADDRESS = `0x${"ef".repeat(32)}`;
const shown = vi.hoisted(() => ({
  rows: [] as unknown[],
  summary: undefined as unknown,
  requests: [] as string[],
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
  useParams: () => ({ address: ADDRESS }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/hooks/api", () => {
  const none = () => ({ data: undefined });
  return {
    usePublicCallRequests: (
      { by, address }: { by: string; address: string },
      { limit, offset }: { limit: number; offset: number },
    ) => {
      shown.requests.push(`${by}/${address}/${limit}/${offset}`);
      return { data: shown.rows, isLoading: false, error: null };
    },
    usePublicCallRequestsSummary: () => ({ data: shown.summary }),
    useContractInstanceBalance: none,
    useContractInstanceBalanceHistory: none,
    useContractInstanceFpcRelationships: none,
    useContractInstanceFpcTransactions: none,
    useChainInfo: none,
    useL1FeeJuicePortalDepositsByAddress: none,
  };
});

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { AddressDetailsPage } = await import("./index");

describe("AddressDetailsPage", () => {
  it("shows the summary's figures over every call, not the first page's, and pages the calls", () => {
    // The first page: 20 non-static calls to one contract.
    shown.rows = Array.from(
      { length: 20 },
      (_, i): PublicCallRequest => ({
        msgSender: ADDRESS,
        contractAddress: `0x${"0c".repeat(32)}`,
        isStaticCall: false,
        calldataHash: `0x${i.toString(16).padStart(64, "0")}`,
        callType: "revertible",
        timestamp: 1_700_000_000_000 - i,
      }),
    );
    shown.summary = {
      total: 21,
      staticCalls: 1,
      distinctContracts: 2,
      distinctSenders: 1,
    } satisfies PublicCallRequestsSummary;
    shown.requests = [];

    const text = renderToStaticMarkup(<AddressDetailsPage />)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");

    expect([...new Set(shown.requests)]).toEqual([`sender/${ADDRESS}/20/0`]);
    expect(text).toContain("Total calls 21 as msg sender");
    expect(text).toContain("Unique contracts 2 contracts called");
    expect(text).toContain("Static calls 1 read-only");
    expect(text).toContain("Public calls 21");
    expect(text).toContain("page 1 of 2");
  });
});
