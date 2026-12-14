import { type CompileSourceRequestEvent } from "@chicmoz-pkg/message-registry";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CompileBackend } from "../../src/svcs/job-manager/backend.js";
import { queueCancelReason } from "../../src/svcs/job-manager/backends/queue-wait.js";

// The real job manager and Batch backend over a stub of Batch's HTTP API: the
// SDK's serializers, deserializers and retries run as in production.

type StubResponse = {
  response: {
    statusCode: number;
    headers: Record<string, string>;
    body: unknown;
  };
};
type StubRequest = { path: string; body?: unknown };

const mocks = vi.hoisted(() => {
  // environment.ts parses these at import.
  process.env.EXECUTION_BACKEND = "aws-batch";
  process.env.AWS_BATCH_JOB_QUEUE = "compile-queue";
  process.env.AWS_BATCH_EXECUTION_ROLE_ARN =
    "arn:aws:iam::000000000000:role/compile";
  process.env.AWS_BATCH_OUTPUT_BUCKET = "compile-output-test-bucket";
  const inFlight = new Set<Promise<unknown>>();
  return {
    batch: vi.fn<(request: StubRequest) => Promise<StubResponse>>(),
    s3: vi.fn<(request: StubRequest) => Promise<StubResponse>>(),
    execFile: vi.fn(),
    listSourcesAt: vi.fn(),
    logsSend: vi.fn(),
    logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    publish: vi.fn(),
    /** The backend calls under way. */
    inFlight,
    track: (value: unknown): unknown => {
      if (value instanceof Promise) {
        inFlight.add(value);
        const drop = () => inFlight.delete(value);
        value.then(drop, drop);
      }
      return value;
    },
  };
});

vi.mock("../../src/logger.js", () => ({ logger: mocks.logger }));
vi.mock("../../src/svcs/message-bus/index.js", () => ({
  publishResult: mocks.publish,
}));
vi.mock("child_process", () => ({ execFile: mocks.execFile }));
vi.mock(
  "../../src/svcs/job-manager/source-listing.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../src/svcs/job-manager/source-listing.js")
    >()),
    listSourcesAt: mocks.listSourcesAt,
  }),
);
vi.mock("@aws-sdk/client-cloudwatch-logs", () => ({
  CloudWatchLogsClient: class {
    send = mocks.logsSend;
  },
  GetLogEventsCommand: class {
    constructor(readonly input: unknown) {}
  },
}));

/**
 * Has the next import of the job manager get a new Batch backend module over
 * the stubs, every call of whose backends is tracked so a test can wait for a
 * poll and all it starts. Registered again for each process a test starts:
 * resetting the module registry keeps a mocked module.
 */
const mockBatchBackend = () =>
  vi.doMock(
    "../../src/svcs/job-manager/backends/aws-batch.js",
    async (importOriginal) => {
      const actual =
        await importOriginal<
          typeof import("../../src/svcs/job-manager/backends/aws-batch.js")
        >();
      const transport = (
        handle: (request: StubRequest) => Promise<StubResponse>,
      ) => ({
        handle,
        updateHttpClientConfig: () => undefined,
        httpHandlerConfigs: () => ({}),
      });
      const credentials = { accessKeyId: "test", secretAccessKey: "test" };
      return {
        ...actual,
        createAwsBatchBackend: (): CompileBackend => {
          const backend = actual.createAwsBatchBackend({
            s3ClientConfig: {
              region: "us-east-1",
              credentials,
              requestHandler: transport(mocks.s3),
            },
            batchClientConfig: {
              region: "us-east-1",
              credentials,
              maxAttempts: 3,
              retryMode: "standard",
              requestHandler: transport(mocks.batch),
            },
          });
          return Object.fromEntries(
            Object.entries(backend).map(([name, value]) => [
              name,
              typeof value === "function"
                ? (...args: unknown[]) =>
                    mocks.track(
                      (value as (...a: unknown[]) => unknown)(...args),
                    )
                : value,
            ]),
          ) as unknown as CompileBackend;
        },
      };
    },
  );

const MINUTE = 60_000;
const POLL_MS = 5000;
const WAIT_LIMIT_MS = 30 * MINUTE;
const CLASS_ID = `0x${"ab".repeat(32)}`;
const GITHUB_URL = "https://github.com/example/aztec-token";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NARGO_TOML = `[package]
name = "token"
type = "contract"

[dependencies]
aztec = { git = "https://github.com/AztecProtocol/aztec-packages/", tag = "v6.0.0", directory = "noir-projects/aztec-nr/aztec" }
`;
const ARTIFACT_JSON = JSON.stringify({
  name: "Token",
  transpiled: true,
  functions: [],
});
const ARTIFACT = Buffer.from(`${ARTIFACT_JSON}\n`);
const SOURCE_FILES = [{ path: "Nargo.toml", content: NARGO_TOML }];

type Attempt = {
  startedAt?: number;
  stoppedAt?: number;
  statusReason?: string;
  container?: { exitCode?: number; logStreamName?: string };
};

/** A job as Batch keeps it, in the shape DescribeJobs gives. */
type BatchJob = {
  jobId: string;
  jobName: string;
  status: string;
  createdAt?: number;
  startedAt?: number;
  stoppedAt?: number;
  statusReason?: string;
  attempts?: Attempt[];
  container?: {
    exitCode?: number;
    environment?: { name: string; value: string }[];
  };
  tags: Record<string, string>;
};

type Answer = { statusCode: number; body: unknown; errorType?: string };
const ok = (body: unknown): Answer => ({ statusCode: 200, body });
const refused = (statusCode: number, errorType: string): Answer => ({
  statusCode,
  body: { message: `Refused with ${errorType}` },
  errorType,
});

const WAITING = ["SUBMITTED", "PENDING", "RUNNABLE"];
/** The operations this service sends; TerminateJob, which stops a started job too, is not one. */
const OPERATIONS = [
  "/v1/describejobdefinitions",
  "/v1/registerjobdefinition",
  "/v1/submitjob",
  "/v1/describejobs",
  "/v1/listjobs",
  "/v1/canceljob",
];

/** Batch's jobs, by Batch job id. */
const jobs = new Map<string, BatchJob>();
/** Fields ListJobs leaves out of a job's summary, which may omit any of them. */
const listingOmits = new Map<string, ("statusReason" | "stoppedAt")[]>();
/** Called with the status of each ListJobs request before it is answered. */
let onListJobs: (status: string) => void;
/** Every Batch request, by its operation's path. */
const sent: { path: string; body: Record<string, unknown> }[] = [];
const sentTo = (path: string) =>
  sent.filter((request) => request.path === path);
/** The Batch job id of each CancelJob request, in order. */
const cancelled = () =>
  sentTo("/v1/canceljob").map(({ body }) => body.jobId as string);

/** CancelJob as Batch documents it: a waiting job fails with the request's reason; any other is left alone. */
const cancelAsDocumented = ({
  jobId,
  reason,
}: {
  jobId: string;
  reason: string;
}): Answer => {
  const job = jobs.get(jobId);
  if (job && WAITING.includes(job.status)) {
    job.status = "FAILED";
    job.statusReason = reason;
  }
  return ok({});
};

let cancelJob: (body: {
  jobId: string;
  reason: string;
}) => Answer | Promise<Answer>;
let describeRefused: (batchJobId: string) => boolean;
let submitThrottles: number;

/** Adds a job to Batch: by default a pinned job of this network, submitted now and waiting to run. */
const addJob = (fields: Partial<BatchJob> = {}): BatchJob => {
  const jobId = randomUUID();
  const job: BatchJob = {
    jobId: `batch-${jobs.size + 1}`,
    jobName: `compile-${jobId}`,
    status: "RUNNABLE",
    createdAt: Date.now(),
    tags: {
      "chicmoz-job-id": jobId,
      "chicmoz-l2-network": "sandbox",
      "chicmoz-contract-class-id": CLASS_ID,
      "chicmoz-version": "1",
      "chicmoz-github-url": GITHUB_URL,
      "chicmoz-aztec-version": "v6.0.0",
      "chicmoz-compiler-image": "contract-compiler:6.0.0",
    },
    container: { environment: [{ name: "GIT_COMMIT", value: COMMIT }] },
    ...fields,
  };
  jobs.set(job.jobId, job);
  return job;
};

const answerBatch = async (
  path: string,
  body: Record<string, unknown>,
): Promise<Answer> => {
  switch (path) {
    case "/v1/describejobdefinitions":
      return ok({ jobDefinitions: [] });
    case "/v1/registerjobdefinition":
      return ok({
        jobDefinitionArn: "arn:job-definition",
        jobDefinitionName: "compile",
        revision: 1,
      });
    case "/v1/submitjob": {
      if (submitThrottles > 0) {
        submitThrottles -= 1;
        return refused(429, "TooManyRequestsException");
      }
      const { jobName, tags, containerOverrides } = body as {
        jobName: string;
        tags: Record<string, string>;
        containerOverrides: {
          environment: { name: string; value: string }[];
        };
      };
      const job = addJob({
        jobName,
        tags,
        container: { environment: containerOverrides.environment },
      });
      return ok({ jobId: job.jobId, jobName });
    }
    case "/v1/describejobs": {
      const ids = body.jobs as string[];
      if (ids.some((id) => describeRefused(id))) {
        return refused(400, "ClientException");
      }
      return ok({ jobs: ids.flatMap((id) => jobs.get(id) ?? []) });
    }
    case "/v1/listjobs":
      onListJobs(body.jobStatus as string);
      return ok({
        jobSummaryList: Array.from(jobs.values())
          .filter(({ status }) => status === body.jobStatus)
          .map(
            ({
              jobId,
              jobName,
              status,
              createdAt,
              stoppedAt,
              statusReason,
            }) => {
              const omits = listingOmits.get(jobId) ?? [];
              return {
                jobId,
                jobName,
                status,
                createdAt,
                stoppedAt: omits.includes("stoppedAt") ? undefined : stoppedAt,
                statusReason: omits.includes("statusReason")
                  ? undefined
                  : statusReason,
              };
            },
          ),
      });
    case "/v1/canceljob":
      return cancelJob(body as { jobId: string; reason: string });
  }
  return refused(400, "ClientException");
};

const respond = ({ statusCode, body, errorType }: Answer): StubResponse => ({
  response: {
    statusCode,
    headers: {
      "content-type": "application/json",
      ...(errorType ? { "x-amzn-errortype": errorType } : {}),
    },
    body: Readable.from([Buffer.from(JSON.stringify(body))]),
  },
});

const handleBatch = async ({ path, body }: StubRequest) => {
  const text =
    body === undefined
      ? "{}"
      : typeof body === "string"
        ? body
        : Buffer.from(body as Uint8Array).toString("utf8");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  sent.push({ path, body: parsed });
  return respond(await answerBatch(path, parsed));
};

/** Lets the backend calls under way, other than `held`, settle with all they start, until none has been under way for a few turns of the event loop. */
const settled = async (held: ReadonlySet<Promise<unknown>> = new Set()) => {
  for (let quiet = 0; quiet < 3; ) {
    const pending = Array.from(mocks.inFlight).filter(
      (call) => !held.has(call),
    );
    if (pending.length > 0) {
      quiet = 0;
      await Promise.allSettled(pending);
      continue;
    }
    await new Promise((resolve) => setImmediate(resolve));
    quiet += 1;
  }
};

/** Resolves once `condition` holds, on real time: vi.waitFor would advance the faked clocks. */
const until = async (condition: () => boolean) => {
  for (let turns = 0; !condition(); turns++) {
    expect(turns).toBeLessThan(1000);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** Runs the polls of the next `ms`, each to its end before the next. */
const pollFor = async (ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += POLL_MS) {
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await settled();
  }
};

type JobManager = typeof import("../../src/svcs/job-manager/index.js");
let jobManager: JobManager | undefined;

/** A new process's job manager. */
const startJobManager = async (): Promise<JobManager> => {
  vi.resetModules();
  mockBatchBackend();
  jobManager = await import("../../src/svcs/job-manager/index.js");
  await jobManager.jobManagerService.init();
  return jobManager;
};

const running = new AbortController().signal;

const request = (): CompileSourceRequestEvent => ({
  jobId: randomUUID(),
  contractClassId: CLASS_ID,
  version: 1,
  githubUrl: GITHUB_URL,
});

const idOf = (job: BatchJob) => job.tags["chicmoz-job-id"];

/** The Batch job a new request's launch submitted. */
const launch = async (manager: JobManager): Promise<BatchJob> => {
  const event = request();
  await manager.handleCompileRequest(event, running);
  const job = Array.from(jobs.values()).find(
    (candidate) => idOf(candidate) === event.jobId,
  );
  if (!job) {
    throw new Error(`No Batch job for ${event.jobId}`);
  }
  return job;
};

const results = () =>
  mocks.publish.mock.calls.map(([result]) => result as Record<string, unknown>);

const cancelWarnings = () =>
  mocks.logger.warn.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes("batch:CancelJob"));

const CAPACITY_OUTPUT =
  "Server at maximum compilation capacity. Please try again later.";

/** The one result of a job this service cancelled while it waited to run. */
const cancellation = (
  job: BatchJob,
  wait = "30 minutes",
): Record<string, unknown> => ({
  jobId: idOf(job),
  contractClassId: CLASS_ID,
  version: 1,
  status: "compilation_failed",
  aztecVersion: "v6.0.0",
  error: "Internal compilation error",
  failureStage: "INTERNAL",
  compileOutput: `The compile job was cancelled after waiting ${wait} to run. Please try again later.`,
});

/** The result of a job that failed as internal, as before. */
const internalFailure = (job: BatchJob): Record<string, unknown> => ({
  ...cancellation(job),
  compileOutput: `The compile job failed because of an internal error (job id ${idOf(job)}). Please try again later.`,
});

const success = (job: BatchJob): unknown =>
  expect.objectContaining({
    jobId: idOf(job),
    status: "success",
    artifactJson: ARTIFACT_JSON,
  });

/** Ends `job`'s one attempt, which ran its last minute, as `status`. */
const ended = (job: BatchJob, status: string, exitCode: number) => {
  const startedAt = Date.now() - MINUTE;
  Object.assign(job, {
    status,
    startedAt,
    stoppedAt: Date.now(),
    attempts: [{ startedAt, stoppedAt: Date.now(), container: { exitCode } }],
  });
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "Date", "performance"],
  });
  cancelJob = cancelAsDocumented;
  describeRefused = () => false;
  onListJobs = () => undefined;
  submitThrottles = 0;
  mocks.batch.mockImplementation(handleBatch);
  mocks.s3.mockImplementation(() =>
    Promise.resolve({
      response: {
        statusCode: 200,
        headers: { "content-length": String(ARTIFACT.length) },
        body: Readable.from([ARTIFACT]),
      },
    }),
  );
  mocks.execFile.mockImplementation(
    (
      _file: string,
      args: string[],
      _options: unknown,
      callback: (
        error: Error | null,
        output?: { stdout: string; stderr: string },
      ) => void,
    ) => {
      if (args[0] === "clone") {
        writeFile(`${args[args.length - 1]}/Nargo.toml`, NARGO_TOML).then(
          () => callback(null, { stdout: "", stderr: "" }),
          (error: Error) => callback(error),
        );
        return;
      }
      callback(null, {
        stdout: args[0] === "rev-parse" ? `${COMMIT}\n` : "",
        stderr: "",
      });
    },
  );
  mocks.listSourcesAt.mockResolvedValue(SOURCE_FILES);
  mocks.logsSend.mockRejectedValue(new Error("No log read is expected"));
  mocks.publish.mockResolvedValue(undefined);
});

afterEach(async () => {
  await jobManager?.jobManagerService.shutdown();
  jobManager = undefined;
  const paths = sent.map(({ path }) => path);
  jobs.clear();
  listingOmits.clear();
  sent.length = 0;
  mocks.inFlight.clear();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  // The job manager and the backend keep their jobs in module state.
  vi.resetModules();
  expect(paths.filter((path) => !OPERATIONS.includes(path))).toEqual([]);
});

describe("a Batch job waiting to run", () => {
  it.each(WAITING)(
    "is cancelled in %s once it has waited 30 minutes, not before, and its cancellation is its one result",
    async (status) => {
      const manager = await startJobManager();
      const job = await launch(manager);
      job.status = status;
      const submittedAt = job.createdAt ?? 0;
      manager.startJobPoller();

      vi.setSystemTime(submittedAt + WAIT_LIMIT_MS - 1 - POLL_MS);
      await pollFor(POLL_MS);
      expect(cancelled()).toEqual([]);
      vi.setSystemTime(submittedAt + WAIT_LIMIT_MS - POLL_MS);
      await pollFor(POLL_MS);
      expect(sentTo("/v1/canceljob").map(({ body }) => body)).toEqual([
        {
          jobId: job.jobId,
          reason: queueCancelReason(
            1800,
            new Date(submittedAt + WAIT_LIMIT_MS),
          ),
        },
      ]);
      expect(results()).toEqual([]);

      await pollFor(3 * POLL_MS);
      expect(results()).toEqual([cancellation(job)]);
      expect(cancelled()).toEqual([job.jobId]);
      expect(mocks.logsSend).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a platform stop", "Your Spot Task was interrupted.", false],
    ["a timeout", "Job attempt duration exceeded timeout", false],
    [
      "a platform stop, its failed description then listing no attempts",
      "Your Spot Task was interrupted.",
      true,
    ],
  ])(
    "is cancelled after %s once its time before and between its attempts' runs reaches 30 minutes, and the cancellation is its one result",
    async (_, attemptReason, attemptsOmitted) => {
      const manager = await startJobManager();
      const job = await launch(manager);
      const submittedAt = job.createdAt ?? 0;
      // It began running 29 minutes in, ran 2 minutes, and was queued again.
      job.attempts = [
        {
          startedAt: submittedAt + 29 * MINUTE,
          stoppedAt: submittedAt + 31 * MINUTE,
          statusReason: attemptReason,
          container: { exitCode: 137, logStreamName: "compile/default/1" },
        },
      ];
      manager.startJobPoller();

      vi.setSystemTime(submittedAt + 32 * MINUTE - 1 - POLL_MS);
      await pollFor(POLL_MS);
      expect(cancelled()).toEqual([]);
      await pollFor(POLL_MS);
      expect(cancelled()).toEqual([job.jobId]);
      if (attemptsOmitted) {
        delete job.attempts;
      }
      await pollFor(POLL_MS);

      expect(cancelled()).toEqual([job.jobId]);
      expect(results()).toEqual([cancellation(job)]);
      expect(mocks.logsSend).not.toHaveBeenCalled();
    },
  );

  it("runs on when it starts as it is cancelled, its success its one result; a started job is never cancelled or terminated", async () => {
    // Batch accepts the call, but the job had already been scheduled.
    cancelJob = () => ok({});
    const manager = await startJobManager();
    const job = await launch(manager);
    manager.startJobPoller();
    vi.setSystemTime((job.createdAt ?? 0) + WAIT_LIMIT_MS);
    await pollFor(POLL_MS);
    expect(cancelled()).toEqual([job.jobId]);

    job.status = "STARTING";
    await pollFor(2 * MINUTE);
    job.status = "RUNNING";
    await pollFor(2 * MINUTE);
    ended(job, "SUCCEEDED", 0);
    await pollFor(POLL_MS);

    expect(cancelled()).toEqual([job.jobId]);
    expect(sentTo("/v1/terminatejob")).toEqual([]);
    expect(results()).toEqual([success(job)]);
  });

  it("keeps its slot while Batch, having accepted its cancellation, still has it waiting, and frees it once it reads as failed", async () => {
    cancelJob = () => ok({});
    const manager = await startJobManager();
    const job = await launch(manager);
    await launch(manager);
    await launch(manager);
    job.createdAt = Date.now() - WAIT_LIMIT_MS;
    manager.startJobPoller();
    // Called at 5 s, and again a minute later while it still waits.
    await pollFor(POLL_MS);
    await pollFor(MINUTE - POLL_MS);
    expect(cancelled()).toEqual([job.jobId]);
    await pollFor(POLL_MS);
    expect(cancelled()).toEqual([job.jobId, job.jobId]);

    const turnedAway = request();
    await manager.handleCompileRequest(turnedAway, running);
    cancelAsDocumented(
      sentTo("/v1/canceljob")[0].body as { jobId: string; reason: string },
    );
    await pollFor(POLL_MS);
    await launch(manager);

    expect(results()).toEqual([
      expect.objectContaining({
        jobId: turnedAway.jobId,
        compileOutput: CAPACITY_OUTPUT,
      }),
      cancellation(job),
    ]);
    expect(sentTo("/v1/submitjob")).toHaveLength(4);
  });

  it("is published as cancelled when its failure read and its log read both fail", async () => {
    const manager = await startJobManager();
    const job = await launch(manager);
    manager.startJobPoller();
    vi.setSystemTime((job.createdAt ?? 0) + WAIT_LIMIT_MS);
    await pollFor(POLL_MS);
    expect(cancelled()).toEqual([job.jobId]);

    // The poll's description succeeds, and each one after it is refused.
    let descriptions = 0;
    describeRefused = (id) => id === job.jobId && ++descriptions > 1;
    await pollFor(POLL_MS);

    expect(descriptions).toBe(3);
    expect(results()).toEqual([cancellation(job)]);
    expect(
      mocks.logger.warn.mock.calls.some(([line]) =>
        String(line).includes("reason=cancelled after waiting 1800 s to run"),
      ),
    ).toBe(true);
  });

  it("fails as before, as internal, when someone else cancelled it, even after an attempt carrying this service's reason", async () => {
    const manager = await startJobManager();
    const job = await launch(manager);
    manager.startJobPoller();
    Object.assign(job, {
      status: "FAILED",
      statusReason: "Cancelled by an operator",
      attempts: [{ statusReason: queueCancelReason(1800, new Date()) }],
    });
    await pollFor(POLL_MS);

    expect(cancelled()).toEqual([]);
    expect(results()).toEqual([internalFailure(job)]);
  });
});

describe("a CancelJob that fails", () => {
  it.each([
    [403, "AccessDeniedException"],
    [400, "ClientException"],
    [429, "TooManyRequestsException"],
    [500, "ServerException"],
  ])(
    "on %i %s leaves launches, polls, results, slots and restart recovery as before, with one request and one warning per call and no call for 5 minutes after it",
    async (statusCode, errorType) => {
      const answered = Promise.withResolvers<void>();
      cancelJob = async () => {
        await answered.promise;
        return refused(statusCode, errorType);
      };
      const manager = await startJobManager();
      const first = await launch(manager);
      const second = await launch(manager);
      manager.startJobPoller();
      vi.setSystemTime(Date.now() + WAIT_LIMIT_MS);

      // The first poll's call waits for its answer while two more polls read
      // the other overdue job.
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await until(() => cancelled().length > 0);
      expect(cancelled()).toEqual([first.jobId]);
      const held = new Set(mocks.inFlight);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await settled(held);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await settled(held);
      expect(
        sentTo("/v1/describejobs").filter(
          ({ body }) => (body.jobs as string[])[0] === second.jobId,
        ),
      ).toHaveLength(2);
      answered.resolve();
      await settled();
      expect(cancelled()).toEqual([first.jobId]);
      expect(cancelWarnings()).toHaveLength(1);
      for (const named of [errorType, idOf(first), idOf(second)]) {
        expect(cancelWarnings()[0]).toContain(named);
      }

      // A throttled launch is sent again.
      submitThrottles = 1;
      await launch(manager);
      expect(sentTo("/v1/submitjob")).toHaveLength(4);
      const turnedAway = request();
      await manager.handleCompileRequest(turnedAway, running);
      expect(results()).toEqual([
        expect.objectContaining({
          jobId: turnedAway.jobId,
          failureStage: "INTERNAL",
          compileOutput: CAPACITY_OUTPUT,
        }),
      ]);

      await pollFor(5 * MINUTE - POLL_MS);
      expect(cancelled()).toEqual([first.jobId]);
      await pollFor(POLL_MS);
      expect(cancelled()).toEqual([first.jobId, second.jobId]);
      // Past the 10 minutes an unknown status is allowed, still running.
      await pollFor(6 * MINUTE);
      expect(cancelled()).toEqual([first.jobId, second.jobId, first.jobId]);
      expect(cancelWarnings()).toHaveLength(3);
      expect(results()).toHaveLength(1);

      ended(first, "SUCCEEDED", 0);
      await pollFor(POLL_MS);
      expect(results().slice(1)).toEqual([success(first)]);

      // A restart takes back the finished job and the waiting ones as before,
      // and calls an overdue one at its first poll.
      await manager.jobManagerService.shutdown();
      const restarted = await startJobManager();
      await restarted.recoverActiveJobs();
      restarted.startJobPoller();
      await pollFor(POLL_MS);
      expect(results().slice(2)).toEqual([success(first)]);
      expect(cancelled()).toEqual([
        first.jobId,
        second.jobId,
        first.jobId,
        second.jobId,
      ]);
      expect(cancelWarnings()).toHaveLength(4);
    },
  );

  it("is followed by a call to an overdue job not yet called, so a fourth is called after three are refused", async () => {
    const overdue = Array.from({ length: 4 }, () =>
      addJob({ createdAt: Date.now() - WAIT_LIMIT_MS - MINUTE }),
    );
    cancelJob = (body) =>
      body.jobId === overdue[3].jobId
        ? cancelAsDocumented(body)
        : refused(403, "AccessDeniedException");
    const manager = await startJobManager();
    await manager.recoverActiveJobs();
    manager.startJobPoller();
    // Calls at 5 s, then 5 minutes after each failure; one that succeeds
    // pauses nothing.
    await pollFor(15 * MINUTE + POLL_MS);
    expect(cancelled().slice(0, 4)).toEqual(overdue.map(({ jobId }) => jobId));
    expect(cancelWarnings()).toHaveLength(cancelled().length - 1);
    await pollFor(POLL_MS);

    expect(results()).toEqual([cancellation(overdue[3])]);
  });

  it("is not followed by a call to a job whose latest status read failed", async () => {
    cancelJob = () => refused(403, "AccessDeniedException");
    const unread = addJob({ createdAt: Date.now() - WAIT_LIMIT_MS });
    const other = addJob({ createdAt: Date.now() - WAIT_LIMIT_MS });
    const manager = await startJobManager();
    await manager.recoverActiveJobs();
    manager.startJobPoller();
    // Calls at 5 s and 305 s; the next may be made at 605 s.
    await pollFor(5 * MINUTE + POLL_MS);
    expect(cancelled()).toEqual([unread.jobId, other.jobId]);
    await pollFor(5 * MINUTE - POLL_MS);
    expect(cancelled()).toHaveLength(2);

    // Its reads fail from the poll before the next call may be made.
    describeRefused = (id) => id === unread.jobId;
    await pollFor(POLL_MS);

    expect(cancelled()).toEqual([unread.jobId, other.jobId, other.jobId]);
  });
});

describe("restart recovery of a job this service cancelled", () => {
  it.each([
    { shape: "no stop time", submittedAgo: 50, requestedAgo: 5 },
    {
      shape: "its first attempt's earlier stop time",
      submittedAgo: 50,
      requestedAgo: 5,
      attemptStoppedAgo: 45,
    },
    {
      shape: "a listing without its status reason",
      submittedAgo: 50,
      requestedAgo: 5,
      listingOmits: ["statusReason" as const],
    },
    {
      shape: "a submission 95 minutes before the restart",
      submittedAgo: 95,
      requestedAgo: 30,
    },
    {
      shape:
        "a stop just inside the window, after a request just before it, that its listing omits",
      submittedAgo: 95,
      requestedAgo: 41,
      stoppedAgo: 39,
      listingOmits: ["stoppedAt" as const],
    },
  ])(
    "takes back one with $shape, dating its end from the request or a later stop, and publishes its cancellation",
    async ({
      submittedAgo,
      requestedAgo,
      attemptStoppedAgo,
      stoppedAgo,
      listingOmits: omitted,
    }) => {
      const restartedAt = Date.now();
      const ago = (minutes: number) => restartedAt - minutes * MINUTE;
      const requestedAt = new Date(ago(requestedAgo));
      const job = addJob({
        status: "FAILED",
        createdAt: ago(submittedAgo),
        statusReason: queueCancelReason(1800, requestedAt),
        ...(stoppedAgo === undefined ? {} : { stoppedAt: ago(stoppedAgo) }),
        ...(attemptStoppedAgo === undefined
          ? {}
          : {
              stoppedAt: ago(attemptStoppedAgo),
              attempts: [
                {
                  startedAt: ago(attemptStoppedAgo + 2),
                  stoppedAt: ago(attemptStoppedAgo),
                  statusReason: "Your Spot Task was interrupted.",
                  container: { exitCode: 137 },
                },
              ],
            }),
      });
      if (omitted) {
        listingOmits.set(job.jobId, omitted);
      }
      const endedAt =
        stoppedAgo === undefined ? requestedAt : new Date(ago(stoppedAgo));

      const manager = await startJobManager();
      // The job manager's own backend module, read directly.
      const { createAwsBatchBackend } = await import(
        "../../src/svcs/job-manager/backends/aws-batch.js"
      );
      expect(
        (
          await createAwsBatchBackend().recoverActiveJobs(
            new Date(restartedAt - 40 * MINUTE),
          )
        ).map(({ finished }) => finished),
      ).toEqual([{ status: "failed", at: endedAt }]);

      await manager.recoverActiveJobs();
      manager.startJobPoller();
      await pollFor(POLL_MS);
      expect(results()).toEqual([cancellation(job)]);
    },
  );

  it("takes back a job listed waiting that failed before its description, and not one described only as a possible cancellation", async () => {
    const restartedAt = Date.now();
    const ago = (minutes: number) => restartedAt - minutes * MINUTE;
    const failing = addJob({ createdAt: ago(60) });
    const failedBefore = addJob({
      status: "FAILED",
      createdAt: ago(60),
      stoppedAt: ago(50),
      statusReason: "Essential container in task exited",
    });
    // It fails before it ran once the RUNNABLE listing has passed it.
    onListJobs = (status) => {
      if (status === "STARTING") {
        Object.assign(failing, {
          status: "FAILED",
          statusReason: "CannotPullContainerError: pull access denied",
        });
      }
    };
    const manager = await startJobManager();
    await manager.recoverActiveJobs();
    manager.startJobPoller();
    await pollFor(POLL_MS);

    expect(
      sentTo("/v1/describejobs").flatMap(({ body }) => body.jobs as string[]),
    ).toEqual(expect.arrayContaining([failing.jobId, failedBefore.jobId]));
    expect(results()).toEqual([
      expect.objectContaining({
        jobId: idOf(failing),
        failureStage: "IMAGE_RESOLUTION",
      }),
    ]);
  });

  it("fails one with no pinned commit as internal, as any job an earlier version launched", async () => {
    const job = addJob({
      status: "FAILED",
      createdAt: Date.now() - 35 * MINUTE,
      statusReason: queueCancelReason(1800, new Date(Date.now() - MINUTE)),
      container: { environment: [] },
    });
    const manager = await startJobManager();
    await manager.recoverActiveJobs();
    manager.startJobPoller();
    await pollFor(POLL_MS);

    expect(results()).toEqual([internalFailure(job)]);
  });

  it("publishes the wait the reason states after the setting changed, and cancels at the wait now set", async () => {
    vi.stubEnv("JOB_QUEUE_TIMEOUT_SECONDS", "90");
    const recovered = addJob({
      status: "FAILED",
      createdAt: Date.now() - 35 * MINUTE,
      statusReason: queueCancelReason(1800, new Date(Date.now() - MINUTE)),
    });
    const manager = await startJobManager();
    await manager.recoverActiveJobs();
    const live = await launch(manager);
    manager.startJobPoller();
    vi.setSystemTime((live.createdAt ?? 0) + 90_000 - POLL_MS);
    await pollFor(2 * POLL_MS);

    expect(results()).toEqual([
      cancellation(recovered),
      cancellation(live, "90 seconds"),
    ]);
  });
});
