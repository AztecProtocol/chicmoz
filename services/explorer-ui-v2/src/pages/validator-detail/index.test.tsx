import { type ChicmozL1ValidatorL1Events } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const ATTESTER = "0x1E4eb676A22Da975135D6B45E32879955f871b00";
const answered = vi.hoisted(() => ({
  l1Events: undefined as unknown,
  l1EventsPending: false,
}));

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ attesterAddress: ATTESTER }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  // The validator route answered 404 for this address.
  useL1L2Validator: () => ({
    data: null,
    isLoading: false,
    isFetching: false,
    isFetchedAfterMount: true,
    isError: false,
  }),
  useL1L2ValidatorL1Events: () => ({
    data: answered.l1Events,
    isPending: answered.l1EventsPending,
    isError: false,
  }),
  useL1L2ValidatorHistory: () => ({ data: [] }),
  useChainInfo: () => ({ data: undefined }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { ValidatorDetailPage } = await import("./index");

const queued: ChicmozL1ValidatorL1Events = {
  events: [
    {
      eventName: "ValidatorQueued",
      l1BlockNumber: 21_739_600n,
      l1BlockTimestamp: Date.UTC(2026, 11, 13, 11, 48),
      l1TransactionHash: `0x${"ce".repeat(32)}`,
      l1LogIndex: 3,
      l1ContractAddress: "0x2c5b7f0e9a41d36c8be70d1f4a9e2b63c80d57ae",
      isFinalized: true,
      counterparty: "0x091f1FA78fE3D0586e0e397F57e74aec4061ACd1",
    },
  ],
  truncated: { state: false, queue: false },
};

describe("ValidatorDetailPage for an address without a validator", () => {
  // The two lookups answer independently; "not found" must wait for the
  // events, and must not hide an address that has some.
  it.each([
    ["its L1 events are still loading", undefined, true, "loading validator…"],
    ["it has L1 events", queued, false, "L1 staking events only"],
    [
      "it has none",
      { events: [], truncated: { state: false, queue: false } },
      false,
      "validator not found",
    ],
    ["the API has no L1 events route", null, false, "validator not found"],
  ])("when %s", (_, l1Events, pending, shown) => {
    answered.l1Events = l1Events;
    answered.l1EventsPending = pending;
    const html = renderToStaticMarkup(<ValidatorDetailPage />);
    expect(html).toContain(shown);
  });
});
