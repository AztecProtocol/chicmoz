import {
  type CompileSourceResultEvent,
  generateL2TopicName,
} from "@chicmoz-pkg/message-registry";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  publishKeyedMessage: vi.fn(),
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("../../src/logger.js", () => ({ logger: mocks.logger }));
vi.mock("@chicmoz-pkg/message-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chicmoz-pkg/message-bus")>()),
  publishKeyedMessage: mocks.publishKeyedMessage,
}));

// explorer-api keeps a job's first result: keyed, a job's results reach one
// partition in the order they were appended.
it("publishes a compile result keyed by its job id", async () => {
  const { publishResult } = await import("../../src/svcs/message-bus/index.js");
  const result: CompileSourceResultEvent = {
    jobId: "job-1",
    contractClassId: `0x${"ab".repeat(32)}`,
    version: 1,
    status: "compilation_failed",
  };

  await publishResult(result);

  expect(mocks.publishKeyedMessage.mock.calls).toEqual([
    [
      generateL2TopicName("SANDBOX", "COMPILE_SOURCE_RESULT_EVENT"),
      "job-1",
      result,
    ],
  ]);
});
