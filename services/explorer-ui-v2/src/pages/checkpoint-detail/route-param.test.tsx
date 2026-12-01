import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({ checkpointNumber: "" }));
const getCheckpoint = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  useParams: () => ({ checkpointNumber: route.checkpointNumber }),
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
vi.mock("~/api", () => ({ CheckpointAPI: { getCheckpoint } }));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { CheckpointDetailPage } = await import("./index");

const render = (checkpointNumber: string) => {
  route.checkpointNumber = checkpointNumber;
  getCheckpoint.mockClear();
  return renderToStaticMarkup(<CheckpointDetailPage />);
};

describe("CheckpointDetailPage route parameter", () => {
  it.each([
    "-1",
    "1.5",
    "0x8340",
    "1".repeat(20),
    "../blocks/latest",
    "9223372036854775808",
    "9".repeat(19),
  ])("shows %j as not found and sends no request", (checkpointNumber) => {
    expect(render(checkpointNumber)).toContain("checkpoint not found");
    expect(getCheckpoint).not.toHaveBeenCalled();
  });

  it.each(["1", "9223372036854775807"])("requests %j", (checkpointNumber) => {
    expect(render(checkpointNumber)).toContain("loading checkpoint");
    expect(getCheckpoint).toHaveBeenCalledWith(checkpointNumber);
  });
});
