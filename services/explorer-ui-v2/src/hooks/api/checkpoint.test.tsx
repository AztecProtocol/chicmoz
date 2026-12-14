import {
  type Query,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// What reading checkpoint 1 answers.
const api = vi.hoisted(() => ({
  getCheckpoint: (): Promise<unknown> => new Promise(() => undefined),
}));
vi.mock("~/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CheckpointAPI: { getCheckpoint: () => api.getCheckpoint() },
}));

// The API modules read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { useFirstCheckpointEpoch } = await import("./checkpoint");
const { readFrame, refreshFor } = await import(
  "~/hooks/websocket/message-callbacks"
);

/** One page's reading of the hook: `read` renders it and returns its value. */
const firstEpochReader = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let epoch: bigint | undefined;
  const Probe = () => {
    epoch = useFirstCheckpointEpoch();
    return null;
  };
  const read = () => {
    renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );
    return epoch;
  };
  read();
  const [query] = queryClient.getQueryCache().getAll();
  return { read, query, queryClient };
};

/** The hook's value, and the query it reads, once checkpoint 1 is `answer` (unset: not answered). */
const firstEpochWith = (...answer: [] | [unknown]) => {
  const { read, query, queryClient } = firstEpochReader();
  if (answer.length > 0) {
    queryClient.setQueryData(query.queryKey, answer[0]);
  }
  return { epoch: read(), query, queryClient };
};

/** Whether the hook reads checkpoint 1 again after `query`'s last answer. */
const readsAgain = (query: Query) => {
  const { refetchInterval } = query.options as {
    refetchInterval?: (query: Query) => number | false | undefined;
  };
  return typeof refetchInterval?.(query) === "number";
};

const PROPOSED_ON_L1 = {
  l1BlockNumber: 4600n,
  l1BlockHash: `0x${"59".repeat(32)}`,
  l1ContractAddress: `0x${"aa".repeat(20)}`,
  isFinalized: false,
};

describe("useFirstCheckpointEpoch", () => {
  it.each([
    ["not answered", [], undefined],
    ["not found", [null], 0n],
    ["found with no epoch yet", [{ epoch: null }], 0n],
    ["found", [{ epoch: 7 }], 7n],
  ] as const)("is %s → %s", (_, answer, expected) => {
    expect(firstEpochWith(...answer).epoch).toBe(expected);
  });

  it("stays at 0 after a failed read while the next read is under way", async () => {
    const { read, query } = firstEpochReader();
    api.getCheckpoint = () => Promise.reject(new Error("unavailable"));
    await query.fetch().catch(() => undefined);
    api.getCheckpoint = () => new Promise(() => undefined);
    void query.fetch();

    // A query with no data is pending again, its error cleared, while it reads.
    expect([query.state.status, read()]).toEqual(["pending", 0n]);
  });

  it("reads checkpoint 1 again until a stored proposal of it fixes its epoch", () => {
    const provisional = firstEpochWith({ epoch: 8, proposedOnL1: null });
    const proposed = firstEpochWith({ epoch: 7, proposedOnL1: PROPOSED_ON_L1 });

    expect([provisional.epoch, readsAgain(provisional.query)]).toEqual([
      8n,
      true,
    ]);
    expect([proposed.epoch, readsAgain(proposed.query)]).toEqual([7n, false]);
  });

  it.each([{ block: {} }, { l2Tips: {} }])(
    "stays fresh, so it is not read again, on %j",
    async (frame) => {
      const { query, queryClient } = firstEpochWith({ epoch: 7 });
      const updates = readFrame(JSON.stringify(frame));
      if (!updates) {
        throw new Error("unreadable frame");
      }
      await refreshFor(queryClient, updates);
      expect(query.state.isInvalidated).toBe(false);
    },
  );
});
