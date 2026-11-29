import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({ epochNumber: "" }));
const getEpoch = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  useParams: () => ({ epochNumber: route.epochNumber }),
}));
// As react-query does: a query runs its function only while enabled, and a
// disabled one is not loading.
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({
    enabled,
    queryFn,
  }: {
    enabled: boolean;
    queryFn: () => unknown;
  }) => {
    if (enabled) {
      void queryFn();
    }
    return { isLoading: enabled };
  },
}));
vi.mock("~/api", () => ({ EpochAPI: { getEpoch } }));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { EpochDetailPage } = await import("./index");

const render = (epochNumber: string) => {
  route.epochNumber = epochNumber;
  getEpoch.mockClear();
  return renderToStaticMarkup(<EpochDetailPage />);
};

describe("EpochDetailPage route parameter", () => {
  it.each(["-1", "1.5", "0x10", "../checkpoints/1", "9223372036854775808"])(
    "shows %j as not found and sends no request",
    (epochNumber) => {
      expect(render(epochNumber)).toContain("epoch not found");
      expect(getEpoch).not.toHaveBeenCalled();
    },
  );

  it.each(["0", "9223372036854775807"])("requests %j", (epochNumber) => {
    expect(render(epochNumber)).toContain("loading epoch");
    expect(getEpoch).toHaveBeenCalledWith(epochNumber);
  });
});
