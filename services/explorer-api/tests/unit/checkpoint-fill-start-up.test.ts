import { expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../../src/environment.js", () => ({
  CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS: 60_000,
  L2_NETWORK_ID: "SANDBOX",
}));
vi.mock("../../src/logger.js", () => ({ logger }));
vi.mock("../../src/svcs/database/controllers/chain-lock.js", () => ({
  withChainLock: vi.fn(),
}));
// Every count of unplaced blocks fails.
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: () => Promise.reject(new Error("connection lost")),
      }),
    }),
  }),
}));

const { fillCheckpointsAtStartUp } = await import(
  "../../src/svcs/database/controllers/l2-checkpoint/place.js"
);

it("the start-up checkpoint fill logs a failed count of unplaced blocks, and the start goes on", async () => {
  await expect(fillCheckpointsAtStartUp()).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith(
    "CHECKPOINT_FILL_FAILED at start-up, the start goes on: connection lost",
  );
});
