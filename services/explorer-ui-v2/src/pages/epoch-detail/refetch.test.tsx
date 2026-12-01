import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, type AxiosAdapter, type AxiosResponse } from "axios";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
  useParams: () => ({ epochNumber: "1058" }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { EpochDetailPage } = await import("./index");
const { EpochAPI } = await import("~/api");
const { default: client } = await import("~/api/client");
const { queryKeyGenerator } = await import("~/hooks/api");

const CHECKPOINT = {
  checkpointNumber: "33600",
  slot: 33877,
  epoch: 1058,
  status: "proposed",
  firstBlock: "46972",
  lastBlock: "46972",
  blockCount: 1,
  archiveRoot: null,
  proposedOnL1: null,
};
// A one-checkpoint epoch as explorer-api serializes it.
const DETAIL = {
  epochNumber: 1058,
  epochDuration: 32,
  firstSlot: 33856,
  lastSlot: 33887,
  ended: false,
  status: "proposed",
  firstCheckpoint: "33600",
  lastCheckpoint: "33600",
  checkpointCount: 1,
  firstBlock: "46972",
  lastBlock: "46972",
  blockCount: 1,
  txCount: 1,
  firstBlockTimestamp: 1795107396000,
  lastBlockTimestamp: 1795107396000,
  proofs: [],
  checkpoints: [CHECKPOINT],
};

// A custom adapter must reject on its own: axios applies validateStatus only in its built-in adapters.
const answer =
  (status: number, data: unknown): AxiosAdapter =>
  (config) => {
    const response: AxiosResponse = {
      data,
      status,
      statusText: "",
      headers: {},
      config,
    };
    return status < 400
      ? Promise.resolve(response)
      : Promise.reject(
          new AxiosError(
            `Request failed with status code ${status}`,
            AxiosError.ERR_BAD_REQUEST,
            config,
            {},
            response,
          ),
        );
  };

describe("EpochDetailPage", () => {
  it("shows an epoch as not found once a refetch answers 404, not the epoch it found before", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queryKey = queryKeyGenerator.epoch("1058");
    const render = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <EpochDetailPage />
        </QueryClientProvider>,
      );
    client.defaults.adapter = answer(200, DETAIL);
    await queryClient.fetchQuery({
      queryKey,
      queryFn: () => EpochAPI.getEpoch("1058"),
    });
    expect(render()).toContain("1 checkpoint · 1 block · slots 33,856");

    client.defaults.adapter = answer(404, "not found");
    await queryClient.refetchQueries({ queryKey });

    expect(render()).toContain("no checkpoint of this epoch is stored");
  });
});
