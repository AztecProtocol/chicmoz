import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("WS_URL", () => {
  it("is the build's WebSocket URL on a build whose version the deployment list marks archived", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
    vi.stubEnv("VITE_WS_URL", "wss://ws.testnet.example.test");
    vi.stubEnv("VITE_NETWORK_VERSION", "v5");
    vi.stubEnv(
      "VITE_CHICMOZ_ALL_UI_URLS",
      "Testnet|https://v5.testnet.example.test|v5|archived",
    );
    const { WS_URL } = await import("./constants");

    expect(WS_URL).toBe("wss://ws.testnet.example.test");
  });
});
