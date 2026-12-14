import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { type JobState } from "../../src/svcs/job-manager/backend.js";
import { createAwsBatchBackend } from "../../src/svcs/job-manager/backends/aws-batch.js";
import { jobName } from "../../src/svcs/job-manager/naming.js";

// The real Batch SDK, its retry strategy included, over a stub transport: the
// retry quota is the SDK's own, one per client, so no cheaper layer shows it.

vi.hoisted(() => {
  // environment.ts parses these at import; the aws-batch backend refuses to start without them.
  process.env.AWS_BATCH_JOB_QUEUE = "compile-queue";
  process.env.AWS_BATCH_EXECUTION_ROLE_ARN =
    "arn:aws:iam::000000000000:role/compile";
  process.env.AWS_BATCH_OUTPUT_BUCKET = "compile-output-test-bucket";
});
vi.mock("../../src/logger.js", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

/** The path of every Batch request sent so far, which names its operation. */
const sent: string[] = [];
let throttling: "none" | "all" | "first" = "none";
const throttledOnce = new Set<string>();

/**
 * Throttles no request, every request, or the first request of each
 * operation from now on, the later ones answered.
 */
const throttle = (mode: typeof throttling) => {
  throttling = mode;
  throttledOnce.clear();
};

/** What DescribeJobs answers. */
let described: unknown = {};

const json = (statusCode: number, body: unknown, errorType?: string) => ({
  response: {
    statusCode,
    headers: {
      "content-type": "application/json",
      ...(errorType ? { "x-amzn-errortype": errorType } : {}),
    },
    body: Readable.from([Buffer.from(JSON.stringify(body))]),
  },
});

const ANSWERS: Record<string, unknown> = {
  // No definition yet, so a launch of a new image registers one.
  "/v1/describejobdefinitions": { jobDefinitions: [] },
  "/v1/registerjobdefinition": {
    jobDefinitionArn: "arn:job-definition",
    jobDefinitionName: "compile",
    revision: 1,
  },
  "/v1/submitjob": { jobId: "batch-job", jobName: "compile" },
};

const throttles = (path: string): boolean => {
  if (throttling === "first" && !throttledOnce.has(path)) {
    throttledOnce.add(path);
    return true;
  }
  return throttling === "all";
};

const transport = {
  handle: (request: { path: string }) => {
    sent.push(request.path);
    return Promise.resolve(
      throttles(request.path)
        ? json(
            429,
            { message: "Too Many Requests" },
            "TooManyRequestsException",
          )
        : json(
            200,
            request.path === "/v1/describejobs"
              ? described
              : (ANSWERS[request.path] ?? {}),
          ),
    );
  },
  updateHttpClientConfig: () => undefined,
  httpHandlerConfigs: () => ({}),
};

const credentials = { accessKeyId: "test", secretAccessKey: "test" };

const jobState = (compilerImage = "contract-compiler:6.0.0"): JobState => {
  const jobId = randomUUID();
  return {
    jobId,
    backendJobName: jobName(jobId),
    contractClassId: `0x${"ab".repeat(32)}`,
    version: 1,
    githubUrl: "https://github.com/example/aztec-token",
    commitHash: "0123456789abcdef0123456789abcdef01234567",
    aztecVersion: "v6.0.0",
    compilerImage,
    createdAt: new Date(),
  };
};

/** How many requests `read` sent once settled, faked time passing for the SDK's retry waits. */
const requestsOf = async (read: Promise<unknown>): Promise<number> => {
  const before = sent.length;
  let settled = false;
  void read.then(
    () => (settled = true),
    () => (settled = true),
  );
  while (!settled) {
    // A real turn of the event loop lets the stubbed response stream along.
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(20);
  }
  await read;
  return sent.length - before;
};

const running = new AbortController().signal;

afterEach(() => {
  vi.useRealTimers();
});

it("keeps the SDK retries of a Batch launch and of a failed job's reads after throttled status reads have used up theirs", async () => {
  const backend = createAwsBatchBackend({
    s3ClientConfig: { region: "us-east-1", credentials },
    // Pinned, so no setting of the machine running the test changes them.
    batchClientConfig: {
      region: "us-east-1",
      credentials,
      maxAttempts: 3,
      retryMode: "standard",
      requestHandler: transport,
    },
  });
  await backend.init();
  // On real timers: a client's first request loads its settings, which takes
  // real time that faked time must not run ahead of.
  const polled = jobState();
  await backend.launch(polled, "compile", running);
  expect(await backend.checkStatus(polled)).toBe("unknown");

  throttle("all");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  expect(await requestsOf(backend.checkStatus(polled))).toBe(3);
  // Until a status read is sent exactly once, with no retry: its client's
  // quota is spent.
  for (let reads = 1; ; reads++) {
    expect(reads).toBeLessThan(500);
    const requests = await requestsOf(backend.checkStatus(polled));
    expect(requests).toBeGreaterThan(0);
    if (requests === 1) {
      break;
    }
  }
  vi.useRealTimers();

  // A new image, so the launch reads and registers its definition too.
  throttle("first");
  let before = sent.length;
  await backend.launch(jobState("contract-compiler:6.1.0"), "compile", running);
  expect(sent.slice(before)).toEqual([
    "/v1/describejobdefinitions",
    "/v1/describejobdefinitions",
    "/v1/registerjobdefinition",
    "/v1/registerjobdefinition",
    "/v1/submitjob",
    "/v1/submitjob",
  ]);

  // The first job failed: its reason and its log read each describe it.
  described = {
    jobs: [
      {
        jobId: "batch-job",
        jobName: "compile",
        status: "FAILED",
        statusReason: "Job attempt duration exceeded timeout",
        container: { exitCode: 137 },
      },
    ],
  };
  throttle("first");
  before = sent.length;
  expect(await backend.getFailureReason(polled)).toBe("timeout");
  throttle("first");
  expect((await backend.readLogs(polled)).diagnostics).toContain(
    "Job attempt duration exceeded timeout",
  );
  expect(sent.slice(before)).toEqual(Array(4).fill("/v1/describejobs"));
}, 20_000);
