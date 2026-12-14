import { type V1Job } from "@kubernetes/client-node";
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { L2_NETWORK_ID } from "../../src/environment.js";
import { type JobState } from "../../src/svcs/job-manager/backend.js";
import { createAwsBatchBackend } from "../../src/svcs/job-manager/backends/aws-batch.js";
import { REQUEST_DEADLINE_MS } from "../../src/svcs/job-manager/backends/deadline.js";
import { READER_NONCE_ENV } from "../../src/svcs/job-manager/backends/k8s-output.js";
import { createK8sBackend } from "../../src/svcs/job-manager/backends/k8s.js";
import { jobName } from "../../src/svcs/job-manager/naming.js";

// A launch's writes against stand-ins for Batch's HTTP API, under the real
// SDK and its retries, and for the Kubernetes API server: answers that come
// late, are lost after the write was carried out, or refuse it.

const mocks = vi.hoisted(() => {
  // environment.ts parses these at import; the aws-batch backend refuses to start without them.
  process.env.AWS_BATCH_JOB_QUEUE = "compile-queue";
  process.env.AWS_BATCH_EXECUTION_ROLE_ARN =
    "arn:aws:iam::000000000000:role/compile";
  process.env.AWS_BATCH_OUTPUT_BUCKET = "compile-output-test-bucket";
  return {
    createNamespacedJob: vi.fn(),
    readNamespacedJob: vi.fn(),
    logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  };
});

vi.mock("../../src/logger.js", () => ({ logger: mocks.logger }));
vi.mock("@kubernetes/client-node", () => ({
  BatchV1Api: class {},
  CoreV1Api: class {},
  KubeConfig: class {
    loadFromDefault = vi.fn();
    makeApiClient() {
      return {
        createNamespacedJob: mocks.createNamespacedJob,
        readNamespacedJob: mocks.readNamespacedJob,
      };
    }
  },
}));

const MINUTE = 60_000;
const NETWORK = L2_NETWORK_ID.toLowerCase();
const BUCKET = process.env.AWS_BATCH_OUTPUT_BUCKET ?? "";
const running = new AbortController().signal;

const jobState = (): JobState => {
  const jobId = randomUUID();
  return {
    jobId,
    backendJobName: jobName(jobId),
    contractClassId: `0x${"ab".repeat(32)}`,
    version: 1,
    githubUrl: "https://github.com/example/aztec-token",
    commitHash: "0123456789abcdef0123456789abcdef01234567",
    aztecVersion: "v6.0.0",
    // A new image each time, so a launch reads and registers its definition.
    compilerImage: `contract-compiler:${randomUUID()}`,
    createdAt: new Date(),
    readerNonce: randomBytes(16).toString("hex"),
  };
};

/** A socket error as Node raises it. */
const socketError = (code: string) =>
  Object.assign(new Error(`socket error ${code}`), { code });

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("a Batch launch", () => {
  type StubResponse = {
    response: {
      statusCode: number;
      headers: Record<string, string>;
      body: Readable;
    };
  };
  type BatchRequest = {
    path: string;
    body: Record<string, unknown>;
    abortSignal?: AbortSignal;
    /** When it was sent, on the faked clock. */
    at: number;
  };
  type BatchJob = {
    jobId: string;
    jobName: string;
    status: string;
    createdAt: number;
    tags: Record<string, string>;
    container: { environment: { name: string; value: string }[] };
  };

  const json = (
    statusCode: number,
    body: unknown,
    errorType?: string,
  ): StubResponse => ({
    response: {
      statusCode,
      headers: {
        "content-type": "application/json",
        ...(errorType ? { "x-amzn-errortype": errorType } : {}),
      },
      body: Readable.from([Buffer.from(JSON.stringify(body))]),
    },
  });
  const refused = (statusCode: number, errorType: string) =>
    Promise.resolve(
      json(statusCode, { message: `Refused with ${errorType}` }, errorType),
    );
  /** A request whose answer never comes, failing as the SDK's handler does once its signal aborts. */
  const unanswered = ({ abortSignal }: BatchRequest) =>
    new Promise<never>((_resolve, reject) => {
      abortSignal?.addEventListener("abort", () =>
        reject(
          Object.assign(new Error("Request aborted"), { name: "AbortError" }),
        ),
      );
    });

  /** Batch's jobs, by Batch job id. */
  const batchJobs = new Map<string, BatchJob>();
  /** Every Batch request, in order. */
  const sent: BatchRequest[] = [];
  const sentTo = (path: string) =>
    sent.filter((request) => request.path === path);

  const addJob = (job: Omit<BatchJob, "jobId" | "status">): BatchJob => {
    const added = {
      ...job,
      jobId: `batch-${batchJobs.size + 1}`,
      status: "RUNNABLE",
    };
    batchJobs.set(added.jobId, added);
    return added;
  };

  /** Batch carrying out a SubmitJob, and its answer. */
  const accept = ({ body }: BatchRequest) => {
    const {
      jobName: name,
      tags,
      containerOverrides,
    } = body as {
      jobName: string;
      tags: Record<string, string>;
      containerOverrides: { environment: { name: string; value: string }[] };
    };
    const job = addJob({
      jobName: name,
      createdAt: Date.now(),
      tags,
      container: { environment: containerOverrides.environment },
    });
    return Promise.resolve(json(200, { jobId: job.jobId, jobName: name }));
  };

  /** How each request of these operations is answered. */
  let onSubmit: (request: BatchRequest) => Promise<StubResponse>;
  let onRegister: (request: BatchRequest) => Promise<StubResponse>;
  let onList: (request: BatchRequest) => Promise<StubResponse>;
  let onDescribe: (request: BatchRequest) => Promise<StubResponse>;

  /** `first` for the first request, `accept` for every later one. */
  const firstThen =
    (first: (request: BatchRequest) => Promise<StubResponse>) =>
    (request: BatchRequest) => {
      onSubmit = accept;
      return first(request);
    };

  /** ListJobs filtered by JOB_NAME, as its API reference describes it: a case-insensitive match, any status, newest first. */
  const listByName = ({ body }: BatchRequest) => {
    const [filter] = body.filters as { name: string; values: string[] }[];
    expect(filter.name).toBe("JOB_NAME");
    return Promise.resolve(
      json(200, {
        jobSummaryList: Array.from(batchJobs.values())
          .filter(
            (job) =>
              job.jobName.toLowerCase() === filter.values[0].toLowerCase(),
          )
          .sort((a, b) => b.createdAt - a.createdAt)
          .map(({ jobId, jobName: name, status, createdAt }) => ({
            jobId,
            jobName: name,
            status,
            createdAt,
          })),
      }),
    );
  };

  const describeById = ({ body }: BatchRequest) =>
    Promise.resolve(
      json(200, {
        jobs: (body.jobs as string[]).flatMap((id) => batchJobs.get(id) ?? []),
      }),
    );

  const transport = {
    handle: (
      request: { path: string; body?: string },
      options?: { abortSignal?: AbortSignal },
    ) => {
      const sentRequest: BatchRequest = {
        path: request.path,
        body: JSON.parse(request.body ?? "{}") as Record<string, unknown>,
        abortSignal: options?.abortSignal,
        at: performance.now(),
      };
      sent.push(sentRequest);
      switch (request.path) {
        case "/v1/describejobdefinitions":
          return Promise.resolve(json(200, { jobDefinitions: [] }));
        case "/v1/registerjobdefinition":
          return onRegister(sentRequest);
        case "/v1/submitjob":
          return onSubmit(sentRequest);
        case "/v1/listjobs":
          return onList(sentRequest);
        case "/v1/describejobs":
          return onDescribe(sentRequest);
      }
      return refused(400, "ClientException");
    },
    updateHttpClientConfig: () => undefined,
    httpHandlerConfigs: () => ({}),
  };

  const credentials = { accessKeyId: "test", secretAccessKey: "test" };

  /** A started backend whose clients have each sent a request, on real timers: a client's first request loads its settings, which takes real time that faked time must not run ahead of. */
  const startBatch = async () => {
    onSubmit = accept;
    onRegister = () =>
      Promise.resolve(json(200, { jobDefinitionArn: "arn:job-definition" }));
    onList = listByName;
    onDescribe = describeById;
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
    const warmUp = jobState();
    await backend.launch(warmUp, "compile", running);
    await backend.checkStatus(warmUp);
    sent.length = 0;
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance"],
    });
    return backend;
  };

  const STEP_MS = 50;

  /** Runs faked time in small steps, each after a real turn of the event loop so stubbed answers can stream, until `done` holds or `limitMs` has passed. */
  const runUntil = async (done: () => boolean, limitMs = 10 * MINUTE) => {
    for (let elapsed = 0; !done() && elapsed < limitMs; elapsed += STEP_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(STEP_MS);
    }
    expect(done()).toBe(true);
  };

  /** What `promise` settles with, faked time running until it does. */
  const settle = async <T>(promise: Promise<T>): Promise<T | Error> => {
    let settled = false;
    const outcome = promise.then(
      (value) => value,
      (error: unknown) => error as Error,
    );
    void outcome.finally(() => {
      settled = true;
    });
    await runUntil(() => settled);
    return outcome;
  };

  /** When each ListJobs request was sent, after the first SubmitJob. */
  const looksAfterSubmit = () =>
    sentTo("/v1/listjobs").map(({ at }) => at - sentTo("/v1/submitjob")[0].at);

  const jobsOf = (state: JobState) =>
    Array.from(batchJobs.values()).filter(
      (job) => job.tags["chicmoz-job-id"] === state.jobId,
    );

  /** The job Batch's status read for `state` asked about. */
  const trackedJob = async (
    backend: ReturnType<typeof createAwsBatchBackend>,
    state: JobState,
  ) => {
    vi.useRealTimers();
    const before = sentTo("/v1/describejobs").length;
    expect(await backend.checkStatus(state)).toBe("running");
    return sentTo("/v1/describejobs").slice(before)[0].body.jobs;
  };

  afterEach(() => {
    batchJobs.clear();
    sent.length = 0;
  });

  it.each([
    [
      "is answered with a 500 ServerException",
      () => refused(500, "ServerException"),
    ],
    ["loses its connection", () => Promise.reject(socketError("ECONNRESET"))],
    ["is never answered", unanswered],
    [
      "is answered with a 503 ThrottlingException",
      () => refused(503, "ThrottlingException"),
    ],
    [
      "is answered with a 500 whose body names ECONNREFUSED",
      () =>
        Promise.resolve(
          json(
            500,
            { message: "Upstream refused", code: "ECONNREFUSED" },
            "ServerException",
          ),
        ),
    ],
  ])(
    "whose SubmitJob %s after Batch accepted it sends it once and tracks the job it submitted",
    async (_, lose) => {
      const backend = await startBatch();
      onSubmit = firstThen(async (request) => {
        await accept(request);
        return lose(request);
      });
      const state = jobState();

      expect(await settle(backend.launch(state, "compile", running))).toBe(
        undefined,
      );

      expect(sentTo("/v1/submitjob")).toHaveLength(1);
      const submitted = jobsOf(state);
      expect(submitted).toHaveLength(1);
      expect(await trackedJob(backend, state)).toEqual([submitted[0].jobId]);
    },
  );

  it.each([
    ["no job", () => undefined],
    [
      "only the job an earlier launch of the request submitted",
      (state: JobState) =>
        addJob({
          jobName: state.backendJobName,
          createdAt: Date.now() - MINUTE,
          tags: {
            "chicmoz-job-id": state.jobId,
            "chicmoz-l2-network": NETWORK,
          },
          container: {
            environment: [
              {
                name: "RESULT_UPLOAD_URL",
                value: "https://compile-output.example/earlier",
              },
            ],
          },
        }),
    ],
  ])(
    "whose SubmitJob fails with no answer before Batch accepted it, with %s listed under its name, fails after looking three times, sending it once",
    async (_, seed) => {
      const backend = await startBatch();
      onSubmit = firstThen(() => refused(500, "ServerException"));
      const state = jobState();
      seed(state);

      const error = await settle(backend.launch(state, "compile", running));

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("ServerException");
      expect(sentTo("/v1/submitjob")).toHaveLength(1);
      expect(looksAfterSubmit()).toEqual([
        expect.closeTo(5_000, -3),
        expect.closeTo(15_000, -3),
        expect.closeTo(30_000, -3),
      ]);
      expect(jobsOf(state).length).toBeLessThan(2);
    },
  );

  it.each([
    [
      "throttled with a 429 TooManyRequestsException",
      () => refused(429, "TooManyRequestsException"),
    ],
    [
      "throttled with a 400 ThrottlingException",
      () => refused(400, "ThrottlingException"),
    ],
    ["refused a connection", () => Promise.reject(socketError("ECONNREFUSED"))],
  ])(
    "whose SubmitJob is %s sends it again and looks for nothing",
    async (_, turnAway) => {
      const backend = await startBatch();
      onSubmit = firstThen(turnAway);
      const state = jobState();

      expect(await settle(backend.launch(state, "compile", running))).toBe(
        undefined,
      );

      expect(sentTo("/v1/submitjob")).toHaveLength(2);
      expect(sentTo("/v1/listjobs")).toEqual([]);
      expect(await trackedJob(backend, state)).toEqual(
        jobsOf(state).map(({ jobId }) => jobId),
      );
    },
  );

  it("whose SubmitJob Batch refuses fails at once, sending it once and looking for nothing", async () => {
    const backend = await startBatch();
    onSubmit = firstThen(() => refused(400, "ClientException"));

    const error = await settle(backend.launch(jobState(), "compile", running));

    expect((error as Error).message).toContain("ClientException");
    expect(sentTo("/v1/submitjob")).toHaveLength(1);
    expect(sentTo("/v1/listjobs")).toEqual([]);
  });

  it("whose first look for a SubmitJob whose answer was lost is never answered looks again and tracks the job", async () => {
    const backend = await startBatch();
    onSubmit = firstThen(async (request) => {
      await accept(request);
      return refused(500, "ServerException");
    });
    onList = (request) => {
      onList = listByName;
      return unanswered(request);
    };
    const state = jobState();

    expect(await settle(backend.launch(state, "compile", running))).toBe(
      undefined,
    );

    // The second look comes when the first one's request is cut off, 15 s
    // after the failure, as scheduled, not a pause later.
    expect(looksAfterSubmit()).toEqual([
      expect.closeTo(5_000, -3),
      expect.closeTo(15_000, -3),
    ]);
    expect(await trackedJob(backend, state)).toEqual(
      jobsOf(state).map(({ jobId }) => jobId),
    );
  });

  it("names neither the upload URL nor the bucket when its looks for a SubmitJob whose answer was lost fail", async () => {
    const backend = await startBatch();
    let uploadUrl = "";
    onSubmit = firstThen(async (request) => {
      await accept(request);
      uploadUrl =
        (
          request.body.containerOverrides as {
            environment: { name: string; value: string }[];
          }
        ).environment.find(({ name }) => name === "RESULT_UPLOAD_URL")?.value ??
        "";
      return refused(500, "ServerException");
    });
    // A refusal quoting the job, as a description carries it, in its
    // message and its error type, which the SDK makes the error's name.
    onDescribe = () =>
      Promise.resolve(
        json(400, { message: `Refused ${uploadUrl} in ${BUCKET}` }, BUCKET),
      );

    const error = await settle(backend.launch(jobState(), "compile", running));

    expect(error).toBeInstanceOf(Error);
    expect(sentTo("/v1/describejobs")).toHaveLength(3);
    const signature = new URL(uploadUrl).searchParams.get("X-Amz-Signature");
    expect(signature).toBeTruthy();
    const written = [
      ...[...mocks.logger.warn.mock.calls, ...mocks.logger.info.mock.calls].map(
        (call: unknown[]) => call.map(String).join(" "),
      ),
      (error as Error).message,
    ].join("\n");
    expect(written).not.toContain(signature);
    expect(written).not.toContain(BUCKET);
  });

  it("whose signal aborts while it registers its job definition rejects at once with the signal's reason, the request aborted, and submits nothing", async () => {
    const backend = await startBatch();
    onRegister = unanswered;
    const membership = new AbortController();
    const lost = new Error("member lost its partition");

    const launching = backend.launch(jobState(), "compile", membership.signal);
    void launching.catch(() => undefined);
    await runUntil(() => sentTo("/v1/registerjobdefinition").length === 1);
    membership.abort(lost);

    expect(await settle(launching)).toBe(lost);
    expect(
      sentTo("/v1/registerjobdefinition").map(
        ({ abortSignal }) => abortSignal?.aborted,
      ),
    ).toEqual([true]);
    expect(sentTo("/v1/submitjob")).toEqual([]);
  });

  it.each([
    [
      "waits to send again a SubmitJob Batch throttled",
      () => refused(429, "TooManyRequestsException"),
      "/v1/submitjob",
    ],
    [
      "looks for a SubmitJob whose answer was lost",
      () => refused(500, "ServerException"),
      "/v1/listjobs",
    ],
  ])(
    "whose signal aborts while it %s rejects with the signal's reason and sends nothing more",
    async (_, first, path) => {
      const backend = await startBatch();
      onSubmit = firstThen(first);
      const membership = new AbortController();
      const lost = new Error("member lost its partition");

      const launching = backend.launch(
        jobState(),
        "compile",
        membership.signal,
      );
      void launching.catch(() => undefined);
      await runUntil(() => sentTo(path).length === 1);
      membership.abort(lost);

      expect(await settle(launching)).toBe(lost);
      const sentBefore = sent.length;
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(sent).toHaveLength(sentBefore);
      expect(sentTo("/v1/submitjob")).toHaveLength(1);
    },
  );

  it("whose job definition registration is never answered fails at its deadline, the request aborted, and submits nothing", async () => {
    const backend = await startBatch();
    onRegister = unanswered;

    const error = await settle(backend.launch(jobState(), "compile", running));

    expect((error as Error).message).toContain(
      `took over ${REQUEST_DEADLINE_MS} ms`,
    );
    const registrations = sentTo("/v1/registerjobdefinition");
    expect(registrations.length).toBeGreaterThan(0);
    expect(
      registrations.map(({ abortSignal }) => abortSignal?.aborted),
    ).toEqual(registrations.map(() => true));
    expect(sentTo("/v1/submitjob")).toEqual([]);
  });
});

describe("a Kubernetes launch", () => {
  /** The API server's Jobs, by name. */
  const k8sJobs = new Map<string, V1Job>();

  /** An error as the Kubernetes client throws it for an answer outside 2xx. */
  const apiError = (code: number, reason: string, name: string) =>
    Object.assign(new Error(`HTTP-Code: ${code}`), {
      code,
      body: JSON.stringify({
        kind: "Status",
        apiVersion: "v1",
        status: "Failure",
        reason,
        details: { name, group: "batch", kind: "jobs" },
        code,
      }),
    });

  /** The API server carrying out a create: the Job stored, or 409 for a name it holds. */
  const create = ({ body }: { body: V1Job }) => {
    const name = body.metadata?.name ?? "";
    if (k8sJobs.has(name)) {
      return Promise.reject(apiError(409, "AlreadyExists", name));
    }
    k8sJobs.set(name, body);
    return Promise.resolve(body);
  };

  const readJob = ({ name }: { name: string }) => {
    const job = k8sJobs.get(name);
    return job
      ? Promise.resolve(job)
      : Promise.reject(apiError(404, "NotFound", name));
  };

  const never = () => new Promise<never>(() => undefined);

  /** `first` for the first create, `create` for every later one. */
  const firstCreate = (first: (args: { body: V1Job }) => Promise<V1Job>) =>
    mocks.createNamespacedJob
      .mockImplementation(create)
      .mockImplementationOnce(first);

  const startK8s = async () => {
    mocks.readNamespacedJob.mockImplementation(readJob);
    const backend = createK8sBackend();
    await backend.init();
    vi.useFakeTimers();
    return backend;
  };

  /** Whether `promise` settled within `ms` of faked time, and with what. */
  const within = async <T>(promise: Promise<T>, ms: number) => {
    let outcome: { value?: T; error?: unknown } | undefined;
    void promise.then(
      (value) => {
        outcome = { value };
      },
      (error: unknown) => {
        outcome = { error };
      },
    );
    await vi.advanceTimersByTimeAsync(ms);
    return outcome;
  };

  afterEach(() => {
    k8sJobs.clear();
  });

  it.each([
    [
      "is never answered after the Job was created",
      (args: { body: V1Job }) => create(args).then(never),
    ],
    ["is never answered before the Job was created", never],
    [
      "is answered with something other than the Job",
      () => Promise.resolve({} as V1Job),
    ],
    [
      "loses its connection after the Job was created",
      (args: { body: V1Job }) =>
        create(args).then(() => Promise.reject(socketError("ECONNRESET"))),
    ],
  ])(
    "whose create %s creates it once more and counts the Job of its name as created",
    async (_, first) => {
      const backend = await startK8s();
      firstCreate(first);
      const state = jobState();

      expect(
        await within(
          backend.launch(state, "compile", running),
          REQUEST_DEADLINE_MS * 3,
        ),
      ).toEqual({ value: undefined });

      expect(mocks.createNamespacedJob).toHaveBeenCalledTimes(2);
      expect(Array.from(k8sJobs.keys())).toEqual([state.backendJobName]);
    },
  );

  it.each([
    [
      "refuses the Job",
      (state: JobState) => {
        firstCreate(() =>
          Promise.reject(apiError(422, "Invalid", state.backendJobName)),
        );
      },
    ],
    [
      "holds a Job of its name that an earlier launch of the request created",
      (state: JobState) => {
        firstCreate(create);
        k8sJobs.set(state.backendJobName, {
          metadata: {
            name: state.backendJobName,
            labels: {
              "chicmoz-job-id": state.jobId,
              "chicmoz-l2-network": NETWORK,
            },
          },
          spec: {
            template: {
              spec: {
                containers: [
                  {
                    name: "reader",
                    env: [{ name: READER_NONCE_ENV, value: "earlier" }],
                  },
                ],
              },
            },
          },
        });
      },
    ],
  ])("fails when the API server %s, creating once", async (_, arrange) => {
    const backend = await startK8s();
    const state = jobState();
    arrange(state);

    const outcome = await within(
      backend.launch(state, "compile", running),
      REQUEST_DEADLINE_MS * 3,
    );

    expect(outcome?.error).toBeInstanceOf(Error);
    expect(mocks.createNamespacedJob).toHaveBeenCalledTimes(1);
  });

  it("whose signal aborts while its create is under way rejects with the signal's reason and creates no more", async () => {
    const backend = await startK8s();
    const membership = new AbortController();
    const lost = new Error("member lost its partition");
    firstCreate(() => {
      membership.abort(lost);
      return Promise.reject(socketError("ECONNRESET"));
    });

    expect(
      await within(
        backend.launch(jobState(), "compile", membership.signal),
        REQUEST_DEADLINE_MS,
      ),
    ).toEqual({ error: lost });
    expect(mocks.createNamespacedJob).toHaveBeenCalledTimes(1);
  });
});
