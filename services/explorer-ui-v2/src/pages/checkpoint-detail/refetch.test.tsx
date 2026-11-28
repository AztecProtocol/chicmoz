import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, type AxiosAdapter, type AxiosResponse } from "axios";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
  useParams: () => ({ checkpointNumber: "33600" }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { CheckpointDetailPage } = await import("./index");
const { CheckpointAPI } = await import("~/api");
const { default: client } = await import("~/api/client");
const { queryKeyGenerator } = await import("~/hooks/api");

const hex = (byte: string) => `0x${byte.repeat(32)}`;
// A single-block checkpoint as explorer-api serializes it.
const DETAIL = {
  checkpointNumber: "33600",
  slot: 33877,
  epoch: 1058,
  status: "finalized",
  firstBlock: "46972",
  lastBlock: "46972",
  blockCount: 1,
  archiveRoot: hex("0b"),
  proposedOnL1: null,
  blocks: [
    {
      height: "46972",
      hash: hex("11"),
      indexWithinCheckpoint: 0,
      txCount: 1,
      timestamp: 1795107396000,
    },
  ],
  proofs: [],
  otherProposals: [],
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

describe("CheckpointDetailPage", () => {
  it("shows a checkpoint as not found once a refetch answers 404, not the checkpoint it found before", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queryKey = queryKeyGenerator.checkpoint("33600");
    const render = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <CheckpointDetailPage />
        </QueryClientProvider>,
      );
    client.defaults.adapter = answer(200, DETAIL);
    await queryClient.fetchQuery({
      queryKey,
      queryFn: () => CheckpointAPI.getCheckpoint("33600"),
    });
    expect(render()).toContain("1 block · slot 33,877");

    client.defaults.adapter = answer(404, "not found");
    await queryClient.refetchQueries({ queryKey });

    expect(render()).toContain("checkpoint not found");
  });
});
