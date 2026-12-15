import { type ChicmozL1ValidatorL1Events } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ATTESTER = "0x1E4eb676A22Da975135D6B45E32879955f871b00";
const state = vi.hoisted(() => ({
  param: "",
  asked: [] as string[],
  l1Events: undefined as unknown,
  pending: false,
  refreshing: false,
}));

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ attesterAddress: state.param }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => ({
  // The validator route answered 404 for this address.
  useL1L2Validator: (address: string) => {
    state.asked.push(address);
    return {
      data: null,
      isLoading: false,
      isFetching: false,
      isFetchedAfterMount: true,
      isError: false,
    };
  },
  useL1L2ValidatorL1Events: (address: string) => {
    state.asked.push(address);
    return {
      data: state.l1Events,
      isPending: state.pending,
      isError: false,
      isFetching: state.pending || state.refreshing,
      isFetchedAfterMount: !state.pending && !state.refreshing,
    };
  },
  useL1L2ValidatorHistory: (address: string) => {
    state.asked.push(address);
    return { data: [], isPending: false, isError: false };
  },
  useChainInfo: () => ({ data: undefined }),
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { ValidatorDetailPage } = await import("./index");

const EMPTY = { events: [], truncated: { state: false, queue: false } };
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

const render = () => renderToStaticMarkup(<ValidatorDetailPage />);

beforeEach(() => {
  Object.assign(state, {
    param: ATTESTER,
    asked: [],
    l1Events: undefined,
    pending: false,
    refreshing: false,
  });
});

describe("ValidatorDetailPage for an address without a validator", () => {
  // The two lookups answer independently; "not found" must wait for the
  // events, and must not hide an address that has some.
  it.each([
    [
      "its L1 events are still loading",
      { pending: true },
      "loading validator…",
    ],
    ["it has L1 events", { l1Events: queued }, "Queue entry submitted"],
    ["it has none", { l1Events: EMPTY }, "validator not found"],
    [
      "its cached empty answer is refreshing",
      { l1Events: EMPTY, refreshing: true },
      "loading validator…",
    ],
    [
      "the API has no L1 events route",
      { l1Events: null },
      "validator not found",
    ],
  ])("when %s", (_, answer, shown) => {
    Object.assign(state, answer);
    expect(render()).toContain(shown);
  });

  it("asks the API nothing for a path segment that is not an address", () => {
    state.param = "not-an-address";
    expect(render()).toContain("not an L1 address");
    expect(state.asked.filter(Boolean)).toEqual([]);
  });
});
