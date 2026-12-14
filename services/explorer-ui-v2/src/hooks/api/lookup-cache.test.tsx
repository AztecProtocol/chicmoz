import { AxiosError, type AxiosAdapter, type AxiosResponse } from "axios";
import { type FC, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FakeDocument } from "~/test-support/fake-dom";

// react-dom reads `window`; react-query decides at import whether it runs on
// a server, where it never fetches on mount.
vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { QueryClientProvider } = await import("@tanstack/react-query");
const { createRoot } = await import("react-dom/client");
const { default: client } = await import("~/api/client");
const { createQueryClient } = await import("~/providers/query-client");
const { lookupLoading, useGetTxEffectByHash } = await import("~/hooks/api");

vi.useFakeTimers({ now: 1_800_000_000_000 });
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const TX = `0x${"cd".repeat(32)}`;
const EFFECT = {
  txHash: TX,
  blockHash: `0x${"ab".repeat(32)}`,
  blockHeight: "7",
  isOrphaned: false,
  timestamp: 1_700_000_000_000,
  txBirthTimestamp: 1_699_999_000_000,
  transactionFee: "1000",
  revertCode: { code: 0 },
  noteHashes: [],
  nullifiers: [],
  l2ToL1Msgs: [],
  publicDataWrites: [],
  privateLogs: [],
  publicLogs: [],
  contractClassLogs: [],
};

let status = 404;
let sent = 0;
client.defaults.adapter = ((config) => {
  sent += 1;
  const answer = status;
  return new Promise((resolve, reject) =>
    setTimeout(() => {
      const response: AxiosResponse = {
        data: answer === 200 ? EFFECT : "failed",
        status: answer,
        statusText: "",
        headers: {},
        config,
      };
      if (answer === 200) {
        resolve(response);
      } else {
        reject(
          new AxiosError(
            `Request failed with status code ${answer}`,
            answer < 500
              ? AxiosError.ERR_BAD_REQUEST
              : AxiosError.ERR_BAD_RESPONSE,
            config,
            {},
            response,
          ),
        );
      }
    }, 20),
  );
}) as AxiosAdapter;

/** What a page that shows a lookup's loading, error and not-found states shows. */
const Shown: FC = () => {
  const query = useGetTxEffectByHash(TX);
  if (lookupLoading(query)) {
    return "loading";
  }
  if (query.isError) {
    return "error";
  }
  return query.data ? "found" : "not found";
};

/** What a visit shows first and 3 s later, and the requests it sends. */
const visit = async (queryClient: ReturnType<typeof createQueryClient>) => {
  const before = sent;
  const container = new FakeDocument().createElement("div");
  const root = createRoot(container as unknown as Element);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Shown />
      </QueryClientProvider>,
    );
  });
  const first = container.textContent;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  const shown = [first, container.textContent, sent - before];
  act(() => {
    root.unmount();
  });
  return shown;
};

describe("a by-id lookup on the app's query client", () => {
  it("asks again on the next visit for what it did not find, and shows loading until it answers; keeps what it found; retries only a failure", async () => {
    const queryClient = createQueryClient();
    status = 404;
    const missing = await visit(queryClient);
    status = 200;
    const appeared = await visit(queryClient);
    const kept = await visit(queryClient);
    status = 503;
    const failing = await visit(createQueryClient());

    expect({ missing, appeared, kept, failing }).toEqual({
      missing: ["loading", "not found", 1],
      appeared: ["loading", "found", 1],
      kept: ["found", "found", 0],
      failing: ["loading", "error", 2],
    });
  });
});
