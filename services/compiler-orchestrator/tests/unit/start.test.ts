import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  backend: {
    name: "test",
    init: vi.fn(),
    launch: vi.fn(),
    checkStatus: vi.fn(),
    fetchArtifact: vi.fn(),
    readLogs: vi.fn(),
    getFailureReason: vi.fn(),
    recoverActiveJobs: vi.fn(),
    getConfigStr: vi.fn(),
  },
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  shutdownMicroservice: vi.fn(),
  startSubscribe: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({ logger: mocks.logger }));
vi.mock("../../src/svcs/job-manager/backends/k8s.js", () => ({
  createK8sBackend: () => mocks.backend,
}));
vi.mock("../../src/svcs/job-manager/backends/aws-batch.js", () => ({
  createAwsBatchBackend: () => mocks.backend,
}));
vi.mock("../../src/svcs/message-bus/index.js", () => ({
  publishMessage: vi.fn(),
}));
vi.mock("@chicmoz-pkg/message-bus", () => ({
  startSubscribe: mocks.startSubscribe,
}));
vi.mock("@chicmoz-pkg/microservice-base", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chicmoz-pkg/microservice-base")>()),
  shutdownMicroservice: mocks.shutdownMicroservice,
}));

const RETRY_DELAY_MS = 30_000;

type JobManager = typeof import("../../src/svcs/job-manager/index.js");
let jobManager: JobManager;

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  jobManager = await import("../../src/svcs/job-manager/index.js");
});

afterEach(async () => {
  await jobManager.jobManagerService.shutdown();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.resetModules();
});

describe("start", () => {
  it("retries a failed restart recovery 30 s apart, consuming no request and starting no poll until one completes", async () => {
    mocks.backend.recoverActiveJobs
      .mockRejectedValueOnce(new Error("listing failed"))
      .mockRejectedValueOnce(new Error("listing failed"))
      // No jobs to recover is a complete recovery.
      .mockResolvedValueOnce([]);
    const { start } = await import("../../src/start.js");

    const started = start();
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
    expect(mocks.backend.recoverActiveJobs).toHaveBeenCalledTimes(1);
    expect(mocks.startSubscribe).not.toHaveBeenCalled();
    // The retry's pause alone: no poll.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.backend.recoverActiveJobs).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await started;

    expect(mocks.startSubscribe).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownMicroservice).not.toHaveBeenCalled();
    // The poll's interval.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * RETRY_DELAY_MS);
    const windows = mocks.backend.recoverActiveJobs.mock.calls.map((args) =>
      (args[0] as Date).getTime(),
    );
    expect(windows).toHaveLength(3);
    expect(new Set(windows).size).toBe(1);
  });

  it("shuts the service down after three failed recoveries, naming each try's failure on one line", async () => {
    mocks.backend.recoverActiveJobs
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second"))
      // The shape of a Kubernetes client error's message.
      .mockRejectedValueOnce(
        Object.assign(new Error("HTTP-Code: 503\nMessage: unavailable"), {
          name: "ApiException",
        }),
      );
    const { start } = await import("../../src/start.js");

    const started = start();
    await vi.advanceTimersByTimeAsync(2 * RETRY_DELAY_MS);
    await started;

    expect(mocks.backend.recoverActiveJobs).toHaveBeenCalledTimes(3);
    // A reason that is not a signal: the process exits non-zero.
    expect(mocks.shutdownMicroservice.mock.calls).toEqual([
      ["restart recovery failed"],
    ]);
    expect(mocks.logger.warn.mock.calls).toEqual([
      [expect.stringContaining("Error: first")],
      [expect.stringContaining("Error: second")],
    ]);
    expect(mocks.logger.error.mock.calls).toEqual([
      [
        expect.stringContaining(
          "ApiException: HTTP-Code: 503 Message: unavailable",
        ),
      ],
    ]);
    expect(mocks.startSubscribe).not.toHaveBeenCalled();
    // Neither a poll nor another attempt is waiting.
    expect(vi.getTimerCount()).toBe(0);
  });
});
