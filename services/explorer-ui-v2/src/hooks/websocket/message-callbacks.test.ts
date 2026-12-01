import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

// The API modules read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { handleWebSocketMessage } = await import("./message-callbacks");
const { queryKeyGenerator } = await import("~/hooks/api");

describe("handleWebSocketMessage", () => {
  it.each([{ block: {} }, { l2Tips: {} }])(
    "marks the checkpoint and epoch details and lists stale on %j",
    async (frame) => {
      const queryClient = new QueryClient();
      const keys = [
        queryKeyGenerator.checkpoint("33600"),
        queryKeyGenerator.checkpoints("33600", 21),
        queryKeyGenerator.epoch("1058"),
        queryKeyGenerator.epochs("1058", 11),
      ];
      for (const key of keys) {
        queryClient.setQueryData(key, null);
      }
      await handleWebSocketMessage(queryClient, JSON.stringify(frame));
      expect(
        keys.map((key) => queryClient.getQueryState(key)?.isInvalidated),
      ).toEqual([true, true, true, true]);
    },
  );
});
