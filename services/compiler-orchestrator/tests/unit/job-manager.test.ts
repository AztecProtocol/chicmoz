import { type EventHandler } from "@chicmoz-pkg/message-bus";
import {
  type CompileSourceRequestEvent,
  generateL2TopicName,
} from "@chicmoz-pkg/message-registry";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type JobLogs,
  type JobState,
  MAX_JOB_LOG_BYTES,
} from "../../src/svcs/job-manager/backend.js";
import { LOG_READ_DEADLINE_MS } from "../../src/svcs/job-manager/backends/deadline.js";
import {
  buildCompileScript,
  buildReaderScript,
} from "../../src/svcs/job-manager/scripts.js";
import { readerBlock } from "./reader-output.js";

const nargoToml = (aztecTag: string) => `[package]
name = "token"
type = "contract"

[dependencies]
aztec = { git = "https://github.com/AztecProtocol/aztec-packages/", tag = "${aztecTag}", directory = "noir-projects/aztec-nr/aztec" }
`;

type GitCallback = (
  error: Error | null,
  output?: { stdout: string; stderr: string },
) => void;

const mocks = vi.hoisted(() => ({
  backend: {
    name: "test",
    init: vi.fn(),
    launch: vi.fn(),
    checkStatus: vi.fn(),
    readLogs: vi.fn(),
    getFailureReason: vi.fn(),
    recoverActiveJobs: vi.fn(),
    getConfigStr: vi.fn(),
  },
  execFile: vi.fn(),
  /** The Kubernetes client, for the one test that runs the real Kubernetes backend. */
  k8s: {
    listNamespacedPod: vi.fn(),
    readNamespacedPod: vi.fn(),
    readNamespacedPodLog: vi.fn(),
  },
  /** Every path the job manager resolves or stats. */
  lookedUp: vi.fn(),
  listSourcesAt: vi.fn(),
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  publishMessage: vi.fn(),
  randomBytes: vi.fn(),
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
  publishMessage: mocks.publishMessage,
}));
vi.mock("@chicmoz-pkg/message-bus", () => ({
  startSubscribe: mocks.startSubscribe,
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
// Each job's reader nonce is NONCE, so a test can write the reader's output first.
vi.mock("crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("crypto")>()),
  randomBytes: mocks.randomBytes,
}));
vi.mock("@kubernetes/client-node", () => ({
  BatchV1Api: class {},
  CoreV1Api: class {},
  KubeConfig: class {
    loadFromDefault = vi.fn();
    makeApiClient() {
      return mocks.k8s;
    }
  },
}));
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return {
    ...actual,
    realpath: (file: string) => {
      mocks.lookedUp(file);
      return actual.realpath(file);
    },
    stat: (file: string) => {
      mocks.lookedUp(file);
      return actual.stat(file);
    },
  };
});

const POLL_INTERVAL_MS = 5000;
const noHeartbeat = () => Promise.resolve();

const request = (
  overrides: Partial<CompileSourceRequestEvent> = {},
): CompileSourceRequestEvent => ({
  jobId: randomUUID(),
  contractClassId: `0x${"ab".repeat(32)}`,
  version: 1,
  githubUrl: "https://github.com/example/aztec-token",
  gitRef: "release/v1",
  subPath: "contracts/main",
  ...overrides,
});

type JobManager = typeof import("../../src/svcs/job-manager/index.js");
let jobManager: JobManager | undefined;

/** The compile-request handler as the service subscribes it, on a fresh job manager. */
const subscribedHandler = async (): Promise<EventHandler> => {
  jobManager = await import("../../src/svcs/job-manager/index.js");
  const { subscribeHandlers } = await import(
    "../../src/svcs/message-bus/handlers.js"
  );
  await subscribeHandlers();
  expect(mocks.startSubscribe).toHaveBeenCalledTimes(1);
  return mocks.startSubscribe.mock.calls[0][0] as EventHandler;
};

const publishedResults = () =>
  mocks.publishMessage.mock.calls.map(([topic, payload]) => {
    expect(topic).toBe("COMPILE_SOURCE_RESULT_EVENT");
    return payload as Record<string, unknown>;
  });

const loggedLines = () =>
  Object.values(mocks.logger).flatMap((log) =>
    log.mock.calls.map((args) => args.map(String).join(" ")),
  );

/**
 * Starts a job, lets the backend report it finished with `logs`, and returns
 * the one result published for it; a later poll must not report it again.
 */
const finishJob = async (
  logs: JobLogs,
  status: "succeeded" | "failed" = "succeeded",
): Promise<Record<string, unknown>> => {
  const handler = await subscribedHandler();
  const event = request();
  await handler.cb(event, noHeartbeat);
  expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
  mocks.backend.checkStatus.mockResolvedValue(status);
  mocks.backend.readLogs.mockResolvedValue(logs);
  jobManager?.startJobPoller();
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  await vi.waitFor(() => expect(mocks.publishMessage).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  expect(mocks.backend.checkStatus).toHaveBeenCalledTimes(1);
  const results = publishedResults();
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    jobId: event.jobId,
    contractClassId: event.contractClassId,
    version: event.version,
  });
  return results[0];
};

const COMPILE_LOG = "===STAGE:COMPILE===\nCompiling contract...\nDone.";
const COMMIT_HASH = "0123456789abcdef0123456789abcdef01234567";
const ARTIFACT_JSON = JSON.stringify({
  name: "Token",
  transpiled: true,
  functions: [],
});
const SOURCE_FILES = [
  { path: "Nargo.toml", content: '[package]\nname = "token"\n' },
  { path: "src/main.nr", content: "contract Token {\r\n\tfn f() {}\r\n}" },
];

const NONCE = "ab".repeat(16);
const marker = (name: string) => `===${name}:${NONCE}===`;

/** The reader's output of `artifact`, its markers carrying NONCE. */
const readerOutput = (artifact = Buffer.from(`${ARTIFACT_JSON}\n`)) =>
  readerBlock(artifact, NONCE).join("\n");

/** The reader's output up to its check, as a reader that failed there leaves it. */
const incompleteReaderOutput = () =>
  readerOutput().split(marker("READER_CHECK_START"))[0];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  mocks.execFile.mockImplementation(
    (
      _file: string,
      args: string[],
      _options: unknown,
      callback: GitCallback,
    ) => {
      if (args[0] !== "clone") {
        callback(null, {
          stdout: args[0] === "rev-parse" ? `${COMMIT_HASH}\n` : "",
          stderr: "",
        });
        return;
      }
      // A clone with one contract at its root and another, on a later Aztec version, under contracts/main.
      const dir = args[args.length - 1];
      mkdir(`${dir}/contracts/main`, { recursive: true })
        .then(() => writeFile(`${dir}/Nargo.toml`, nargoToml("v5.9.0")))
        .then(() =>
          writeFile(`${dir}/contracts/main/Nargo.toml`, nargoToml("v6.1.0")),
        )
        .then(
          () => callback(null, { stdout: "", stderr: "" }),
          (error: Error) => callback(error),
        );
    },
  );
  mocks.backend.launch.mockResolvedValue(undefined);
  mocks.listSourcesAt.mockResolvedValue(SOURCE_FILES);
  mocks.publishMessage.mockResolvedValue(undefined);
  mocks.randomBytes.mockImplementation((size: number) =>
    Buffer.alloc(size, 0xab),
  );
});

afterEach(async () => {
  await jobManager?.jobManagerService.shutdown();
  jobManager = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  // The job manager keeps its active jobs in module state.
  vi.resetModules();
});

describe("compile request handler", () => {
  it("starts exactly one compile job with the request's fields", async () => {
    const handler = await subscribedHandler();
    expect(handler.topic).toBe(
      generateL2TopicName("SANDBOX", "COMPILE_SOURCE_REQUEST_EVENT"),
    );
    const event = request();

    await handler.cb(event, noHeartbeat);

    expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
    expect(mocks.backend.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: event.jobId,
        backendJobName: `compile-${event.jobId}`,
        contractClassId: event.contractClassId,
        version: event.version,
        githubUrl: event.githubUrl,
        gitRef: event.gitRef,
        subPath: event.subPath,
        commitHash: COMMIT_HASH,
        aztecVersion: "v6.1.0",
        compilerImage: "contract-compiler:6.1.0",
      }),
      {
        compileScript: buildCompileScript(event.subPath),
        readerScript: buildReaderScript(),
      },
      expect.any(AbortSignal),
    );
    const [, { compileScript }] = mocks.backend.launch.mock.calls[0] as [
      unknown,
      { compileScript: string },
    ];
    for (const value of [event.githubUrl, event.gitRef, event.subPath]) {
      expect(compileScript).not.toContain(value);
    }
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it("launches each job with a reader nonce of its own", async () => {
    const { randomBytes } =
      await vi.importActual<typeof import("crypto")>("crypto");
    mocks.randomBytes.mockImplementation(randomBytes);
    const handler = await subscribedHandler();

    await handler.cb(request(), noHeartbeat);
    await handler.cb(request(), noHeartbeat);

    const nonces = mocks.backend.launch.mock.calls.map(
      ([state]) => (state as JobState).readerNonce,
    );
    expect(nonces).toEqual([
      expect.stringMatching(/^[0-9a-f]{32}$/),
      expect.stringMatching(/^[0-9a-f]{32}$/),
    ]);
    expect(nonces[0]).not.toBe(nonces[1]);
    for (const nonce of nonces) {
      expect(loggedLines().join("\n")).not.toContain(nonce);
    }
  });

  it("acknowledges a redelivered request whose job is already running", async () => {
    const handler = await subscribedHandler();
    const event = request();

    await handler.cb(event, noHeartbeat);
    await handler.cb(event, noHeartbeat);

    expect(mocks.execFile).toHaveBeenCalledTimes(4);
    expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it("hands the repository inputs to git as separate arguments", async () => {
    const handler = await subscribedHandler();
    const event = request();

    await handler.cb(event, noHeartbeat);

    const gitCalls = mocks.execFile.mock.calls.map(
      ([file, args]) => [file, args] as [string, string[]],
    );
    expect(gitCalls.map(([file]) => file)).toEqual([
      "git",
      "git",
      "git",
      "git",
    ]);
    expect(gitCalls[0][1]).toEqual([
      "clone",
      "--depth",
      "1",
      event.githubUrl,
      expect.any(String),
    ]);
    expect(gitCalls[1][1]).toEqual([
      "fetch",
      "--depth",
      "1",
      "origin",
      "--",
      event.gitRef,
    ]);
    expect(gitCalls[2][1]).toEqual(["checkout", "--detach", "FETCH_HEAD"]);
    expect(gitCalls[3][1]).toEqual(["rev-parse", "HEAD"]);
  });

  it("launches the job at the commit its fetched ref resolved to, in the sub-path's real path", async () => {
    mocks.execFile.mockImplementationOnce(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: GitCallback,
      ) => {
        // A sub-path through a link that stays inside the checkout.
        const dir = args[args.length - 1];
        mkdir(`${dir}/contracts/main`, { recursive: true })
          .then(() =>
            writeFile(`${dir}/contracts/main/Nargo.toml`, nargoToml("v6.1.0")),
          )
          .then(() => symlink("contracts", `${dir}/linked`))
          .then(
            () => callback(null, { stdout: "", stderr: "" }),
            (error: Error) => callback(error),
          );
      },
    );
    const handler = await subscribedHandler();
    const event = request({ subPath: "linked/./main" });

    await handler.cb(event, noHeartbeat);

    const [clone, , checkout, revParse] = mocks.execFile.mock.calls as [
      string,
      string[],
      { cwd?: string },
    ][];
    // Resolved where the ref was checked out, after it was.
    expect(checkout?.[1][0]).toBe("checkout");
    expect(revParse?.[1]).toEqual(["rev-parse", "HEAD"]);
    expect(revParse?.[2].cwd).toBe(clone?.[1].at(-1));
    expect(mocks.backend.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        commitHash: COMMIT_HASH,
        subPath: "contracts/main",
      }),
      {
        compileScript: buildCompileScript("contracts/main"),
        readerScript: buildReaderScript(),
      },
      expect.any(AbortSignal),
    );
  });

  it.each([
    {
      repository: "whose commit ids are not SHA-1",
      revParse: (callback: GitCallback) =>
        callback(null, { stdout: `${"a".repeat(64)}\n`, stderr: "" }),
      failureStage: "CHECKOUT",
      compileOutput: "Only repositories with SHA-1 commit ids are supported",
    },
    {
      repository: "with no commit",
      revParse: (callback: GitCallback) =>
        callback(
          Object.assign(new Error("fatal: ambiguous argument 'HEAD'"), {
            code: 128,
          }),
        ),
      failureStage: "CHECKOUT",
      compileOutput: "The repository has no commit to check out",
    },
    {
      repository: "whose commit git could not be started to read",
      revParse: (callback: GitCallback) =>
        callback(
          Object.assign(new Error("spawn git EAGAIN"), { code: "EAGAIN" }),
        ),
      failureStage: "INTERNAL",
      compileOutput: expect.any(String) as unknown,
    },
  ])(
    "fails a repository $repository at $failureStage, starting no job",
    async ({ revParse, failureStage, compileOutput }) => {
      const git = mocks.execFile.getMockImplementation()!;
      mocks.execFile.mockImplementation(
        (
          file: string,
          args: string[],
          options: unknown,
          callback: GitCallback,
        ) =>
          args[0] === "rev-parse"
            ? revParse(callback)
            : (git(file, args, options, callback) as unknown),
      );
      const handler = await subscribedHandler();
      const event = request();

      await handler.cb(event, noHeartbeat);

      expect(publishedResults()).toEqual([
        expect.objectContaining({
          jobId: event.jobId,
          failureStage,
          compileOutput,
        }),
      ]);
      expect(mocks.backend.launch).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "repository URL that is not a GitHub repository URL",
      { githubUrl: "https://gitlab.com/example/aztec-token" },
    ],
    ["git ref with a space", { gitRef: "main branch" }],
    ["git ref starting with a dash", { gitRef: "--help" }],
    ["git ref containing ..", { gitRef: "main..other" }],
    ["git ref over 255 characters", { gitRef: "r".repeat(256) }],
    ["sub-path with a space", { subPath: "contracts main" }],
    ["sub-path containing ..", { subPath: "../outside" }],
    // Resolves to `contracts`, yet is 1025 characters long.
    [
      "sub-path over 1024 characters",
      { subPath: `${"./".repeat(508)}contracts` },
    ],
  ])("refuses a %s before running git or the backend", async (_, overrides) => {
    const handler = await subscribedHandler();

    await handler.cb(request(overrides), noHeartbeat);

    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.backend.launch).not.toHaveBeenCalled();
    expect(publishedResults()).toEqual([
      expect.objectContaining({
        status: "compilation_failed",
        failureStage: "INPUT_VALIDATION",
      }),
    ]);
  });

  const MARKER = "synthetic-internal-marker";

  it.each([
    {
      failure: "the backend cannot start the job",
      fail: () =>
        mocks.backend.launch.mockRejectedValue(new Error(`launch ${MARKER}`)),
      aztecVersion: "v6.1.0",
    },
    {
      failure: "the job's inputs cannot be prepared",
      fail: () => vi.stubEnv("TMPDIR", `/nonexistent-${MARKER}`),
      aztecVersion: undefined,
    },
  ])(
    "publishes a fixed message and logs the cause once when $failure",
    async ({ fail, aztecVersion }) => {
      fail();
      const handler = await subscribedHandler();
      const event = request();

      await expect(handler.cb(event, noHeartbeat)).resolves.toBeUndefined();

      const results = publishedResults();
      expect(results).toEqual([
        expect.objectContaining({
          jobId: event.jobId,
          status: "compilation_failed",
          error: "Internal compilation error",
          failureStage: "INTERNAL",
          aztecVersion,
        }),
      ]);
      expect(results[0].compileOutput).toContain(event.jobId);
      expect(JSON.stringify(results[0])).not.toContain(MARKER);
      const causeLines = loggedLines().filter((line) => line.includes(MARKER));
      expect(causeLines).toHaveLength(1);
      expect(causeLines[0]).toContain(event.jobId);
    },
  );

  type ManifestLayout = {
    manifest: string;
    /** Puts something other than a readable manifest at `file`. */
    lay: (file: string, outside: string) => Promise<unknown>;
    needsMkfifo?: true;
  };

  const mkfifo = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((dir) => path.join(dir, "mkfifo"))
    .find((file) => existsSync(file));

  it.each([
    ["longer than Docker allows", `v${"0".repeat(129)}`],
    ["with a character Docker forbids", "v6.1.0/other"],
  ])(
    "fails at IMAGE_RESOLUTION, starting no job, an Aztec tag %s",
    async (_, tag) => {
      mocks.execFile.mockImplementationOnce(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: GitCallback,
        ) => {
          const dir = args[args.length - 1];
          mkdir(`${dir}/contracts/main`, { recursive: true })
            .then(() =>
              writeFile(`${dir}/contracts/main/Nargo.toml`, nargoToml(tag)),
            )
            .then(
              () => callback(null, { stdout: "", stderr: "" }),
              (error: Error) => callback(error),
            );
        },
      );
      const handler = await subscribedHandler();
      const event = request({ gitRef: undefined });

      await handler.cb(event, noHeartbeat);

      expect(publishedResults()).toEqual([
        expect.objectContaining({
          jobId: event.jobId,
          status: "compilation_failed",
          failureStage: "IMAGE_RESOLUTION",
          compileOutput:
            "dependencies.aztec.tag in contracts/main/Nargo.toml is not a compiler image tag",
        }),
      ]);
      expect(publishedResults()[0]?.aztecVersion).toBeUndefined();
      expect(mocks.backend.launch).not.toHaveBeenCalled();
    },
  );

  it.for<ManifestLayout>([
    {
      manifest: "links out of the checkout",
      lay: (file, outside) => symlink(`${outside}/main/Nargo.toml`, file),
    },
    {
      manifest: "is larger than 64 KiB",
      lay: (file) =>
        writeFile(file, `${nargoToml("v6.1.0")}#${"x".repeat(64 * 1024)}\n`),
    },
    { manifest: "is a directory", lay: (file) => mkdir(file) },
    {
      manifest: "is a FIFO",
      lay: async (file) => {
        const { execFile } =
          await vi.importActual<typeof import("node:child_process")>(
            "node:child_process",
          );
        await promisify(execFile)(mkfifo ?? "mkfifo", [file]);
      },
      needsMkfifo: true,
    },
  ])(
    "fails at NARGO_DISCOVERY when the manifest $manifest",
    async ({ lay, needsMkfifo }, { skip }) => {
      skip(needsMkfifo === true && mkfifo === undefined, "no mkfifo on PATH");
      // A readable manifest outside the checkout, which must not be read.
      const outside = await mkdtemp(path.join(tmpdir(), "outside-checkout-"));
      try {
        await mkdir(`${outside}/main`);
        await writeFile(`${outside}/main/Nargo.toml`, nargoToml("v6.1.0"));
        mocks.execFile.mockImplementationOnce(
          (
            _file: string,
            args: string[],
            _options: unknown,
            callback: GitCallback,
          ) => {
            const dir = args[args.length - 1];
            mkdir(`${dir}/contracts/main`, { recursive: true })
              .then(() => lay(`${dir}/contracts/main/Nargo.toml`, outside))
              .then(
                () => callback(null, { stdout: "", stderr: "" }),
                (error: Error) => callback(error),
              );
          },
        );
        const handler = await subscribedHandler();
        const event = request({ gitRef: undefined });

        await handler.cb(event, noHeartbeat);

        expect(publishedResults()).toEqual([
          expect.objectContaining({
            jobId: event.jobId,
            status: "compilation_failed",
            failureStage: "NARGO_DISCOVERY",
            compileOutput:
              "Could not find readable Nargo.toml at contracts/main/Nargo.toml",
          }),
        ]);
        expect(mocks.backend.launch).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("fails at CHECKOUT a sub-path that is missing, names a file or leads out of the checkout", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "outside-checkout-"));
    try {
      await mkdir(`${outside}/main`);
      await writeFile(`${outside}/main/Nargo.toml`, nargoToml("v6.1.0"));
      const layouts = [
        (dir: string) => symlink(outside, `${dir}/contracts`),
        (dir: string) =>
          mkdir(`${dir}/contracts`).then(() =>
            writeFile(`${dir}/contracts/main`, nargoToml("v6.1.0")),
          ),
        () => Promise.resolve(),
      ];
      const git = mocks.execFile.getMockImplementation()!;
      let clones = 0;
      mocks.execFile.mockImplementation(
        (
          file: string,
          args: string[],
          options: unknown,
          callback: GitCallback,
        ) =>
          args[0] === "clone"
            ? layouts[clones++](args[args.length - 1]).then(
                () => callback(null, { stdout: "", stderr: "" }),
                (error: Error) => callback(error),
              )
            : (git(file, args, options, callback) as unknown),
      );
      const handler = await subscribedHandler();
      const events = layouts.map(() => request({ gitRef: undefined }));

      for (const event of events) {
        await handler.cb(event, noHeartbeat);
      }

      expect(publishedResults()).toEqual(
        events.map(({ jobId }) => ({
          jobId,
          contractClassId: events[0].contractClassId,
          version: events[0].version,
          status: "compilation_failed",
          error: "Repository checkout failed",
          failureStage: "CHECKOUT",
          compileOutput: "Could not enter sub-path: contracts/main",
        })),
      );
      expect(mocks.backend.launch).not.toHaveBeenCalled();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("fails an absolute sub-path at CHECKOUT before looking any path up", async () => {
    const handler = await subscribedHandler();
    const event = request({ gitRef: undefined, subPath: "/contracts/main" });

    await handler.cb(event, noHeartbeat);

    expect(publishedResults()).toEqual([
      expect.objectContaining({
        jobId: event.jobId,
        status: "compilation_failed",
        failureStage: "CHECKOUT",
        compileOutput: "Could not enter sub-path: /contracts/main",
      }),
    ]);
    expect(mocks.lookedUp).not.toHaveBeenCalled();
    expect(mocks.backend.launch).not.toHaveBeenCalled();
  });

  it("publishes git's own output when the clone fails", async () => {
    const gitOutput =
      "Command failed: git clone\nfatal: repository 'https://github.com/example/aztec-token/' not found";
    mocks.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: unknown,
        callback: GitCallback,
      ) => callback(new Error(gitOutput)),
    );
    const handler = await subscribedHandler();

    await handler.cb(request(), noHeartbeat);

    expect(publishedResults()).toEqual([
      expect.objectContaining({
        status: "clone_failed",
        failureStage: "CLONE",
        compileOutput: `Failed to clone repository: ${gitOutput}`,
      }),
    ]);
  });

  it("heartbeats through a clone until a heartbeat fails, then stops git, publishes nothing and rejects", async () => {
    const cloneStarted = Promise.withResolvers<void>();
    mocks.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        { signal }: { signal?: AbortSignal },
        callback: GitCallback,
      ) => {
        cloneStarted.resolve();
        // A clone that ends only when its signal aborts it, as execFile does.
        signal?.addEventListener("abort", () =>
          callback(
            Object.assign(new Error("The operation was aborted"), {
              name: "AbortError",
            }),
          ),
        );
      },
    );
    const lost = new Error("member lost its partition");
    const heartbeat = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(lost);
    const handler = await subscribedHandler();

    const rejected = expect(handler.cb(request(), heartbeat)).rejects.toBe(
      lost,
    );
    await cloneStarted.promise;
    // Well inside the 30 s session, the clone has outlasted every scripted heartbeat.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(heartbeat).toHaveBeenCalledTimes(3);
    await rejected;

    const [, , { signal }] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { signal?: AbortSignal },
    ];
    expect(signal?.aborted).toBe(true);
    expect(mocks.publishMessage).not.toHaveBeenCalled();
    expect(mocks.backend.launch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(heartbeat).toHaveBeenCalledTimes(3);
  });

  it("starts no job and publishes nothing when its signal aborts once the inputs are resolved", async () => {
    await subscribedHandler();
    const membership = new AbortController();
    const lost = new Error("member lost its partition");
    const git = mocks.execFile.getMockImplementation()!;
    mocks.execFile.mockImplementation(
      (
        file: string,
        args: string[],
        options: unknown,
        callback: GitCallback,
      ) => {
        // The last git step succeeds as the membership is lost.
        if (args[0] === "rev-parse") {
          membership.abort(lost);
        }
        return git(file, args, options, callback) as unknown;
      },
    );

    await expect(
      jobManager!.handleCompileRequest(request(), membership.signal),
    ).rejects.toBe(lost);

    const steps = mocks.execFile.mock.calls.map(
      (call) => (call as [string, string[]])[1][0],
    );
    expect(steps).toEqual(["clone", "fetch", "checkout", "rev-parse"]);
    expect(mocks.backend.launch).not.toHaveBeenCalled();
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  it("publishes nothing and rejects when its signal aborts while the launch fails", async () => {
    await subscribedHandler();
    const membership = new AbortController();
    const lost = new Error("member lost its partition");
    mocks.backend.launch.mockImplementation(() => {
      membership.abort(lost);
      return Promise.reject(new Error("launch interrupted"));
    });

    await expect(
      jobManager!.handleCompileRequest(request(), membership.signal),
    ).rejects.toBe(lost);

    expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
    expect(mocks.publishMessage).not.toHaveBeenCalled();
  });

  /** The results a request publishes itself, and how to make it publish each. */
  const requestResults: Array<{
    result: string;
    overrides: Partial<CompileSourceRequestEvent>;
    setup: () => unknown;
  }> = [
    {
      result: "input rejection",
      overrides: { gitRef: "--help" },
      setup: () => undefined,
    },
    {
      result: "capacity rejection",
      overrides: {},
      setup: () => vi.stubEnv("MAX_CONCURRENT_JOBS", "0"),
    },
    {
      result: "clone failure",
      overrides: {},
      setup: () =>
        mocks.execFile.mockImplementation(
          (
            _file: string,
            _args: string[],
            _options: unknown,
            callback: GitCallback,
          ) => callback(new Error("fatal: repository not found")),
        ),
    },
    {
      result: "launch failure",
      overrides: {},
      setup: () =>
        mocks.backend.launch.mockRejectedValue(new Error("launch failed")),
    },
  ];

  it.each(requestResults)(
    "rejects with the publication's error when its $result result fails to publish",
    async ({ overrides, setup }) => {
      setup();
      const unavailable = new Error("broker unavailable");
      mocks.publishMessage.mockRejectedValue(unavailable);
      const handler = await subscribedHandler();

      await expect(handler.cb(request(overrides), noHeartbeat)).rejects.toBe(
        unavailable,
      );
      expect(mocks.publishMessage).toHaveBeenCalledTimes(1);
    },
  );

  it.each(requestResults)(
    "rejects when its $result result fails to publish, after a failed heartbeat too",
    async ({ overrides, setup }) => {
      setup();
      const publishing = Promise.withResolvers<void>();
      const publication = Promise.withResolvers<void>();
      mocks.publishMessage.mockImplementation(() => {
        publishing.resolve();
        return publication.promise;
      });
      const lost = new Error("member lost its partition");
      const heartbeat = vi.fn<() => Promise<void>>().mockRejectedValue(lost);
      const handler = await subscribedHandler();

      const rejected = expect(
        handler.cb(request(overrides), heartbeat),
      ).rejects.toBe(lost);
      await publishing.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(heartbeat).toHaveBeenCalledTimes(1);
      publication.reject(new Error("broker unavailable"));
      await rejected;
    },
  );

  it("publishes a failed result for a job the backend reports failed", async () => {
    mocks.backend.getFailureReason.mockResolvedValue("timeout");

    const result = await finishJob(
      { compileLog: "===STAGE:COMPILE===" },
      "failed",
    );

    expect(result).toMatchObject({
      status: "timeout",
      failureStage: "TIMEOUT",
      error: "Compilation job timed out",
    });
  });

  const DIAGNOSTICS_MARKER = "synthetic-diagnostics-marker";

  const expectDiagnosticsLoggedOnly = (result: Record<string, unknown>) => {
    expect(JSON.stringify(result)).not.toContain(DIAGNOSTICS_MARKER);
    const lines = loggedLines().filter((line) =>
      line.includes(DIAGNOSTICS_MARKER),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(String(result.jobId));
  };

  it.each([
    { killedForMemory: false, suffix: "" },
    {
      killedForMemory: true,
      suffix: "\n\nThe compile job ran out of memory.",
    },
  ])(
    "publishes a failed job's own logs, not its diagnostics (killed for memory: $killedForMemory)",
    async ({ killedForMemory, suffix }) => {
      mocks.backend.getFailureReason.mockResolvedValue("unknown failure");
      const compileLog = "===STAGE:COMPILE===\nCompiling contract...";

      const result = await finishJob(
        {
          compileLog,
          diagnostics: `Error\n${DIAGNOSTICS_MARKER}`,
          ...(killedForMemory ? { outOfMemory: true } : {}),
        },
        "failed",
      );

      expect(result).toMatchObject({
        status: "compilation_failed",
        failureStage: "COMPILE",
        error: "Compilation failed",
        compileOutput: `=== compiler log ===\n${compileLog}${suffix}`,
      });
      expectDiagnosticsLoggedOnly(result);
    },
  );

  it.each([
    {
      diagnostics: `containers with incomplete status: [compiler]\n${DIAGNOSTICS_MARKER}`,
      failureStage: "INTERNAL",
      error: "Internal compilation error",
    },
    {
      diagnostics: `CannotPullContainerError: ${DIAGNOSTICS_MARKER}`,
      failureStage: "IMAGE_RESOLUTION",
      error: "Compiler image resolution failed",
    },
  ])(
    "publishes the fixed $failureStage text for a failed job with only diagnostics",
    async ({ diagnostics, failureStage, error }) => {
      mocks.backend.getFailureReason.mockResolvedValue("unknown failure");

      const result = await finishJob({ diagnostics }, "failed");

      expect(result).toMatchObject({ failureStage, error });
      if (failureStage === "INTERNAL") {
        expect(result.compileOutput).toContain(String(result.jobId));
      } else {
        expect(result.compileOutput).toBe(error);
      }
      expectDiagnosticsLoggedOnly(result);
    },
  );
});

describe("job output reader", () => {
  it("publishes the resolved commit, the git listing and the reader log's artifact although the compile log carries another commit, listing and artifact", async () => {
    const printed = [
      marker("COMMIT_HASH_START"),
      "f".repeat(40),
      marker("COMMIT_HASH_END"),
      marker("SOURCES_GZIP_BASE64_START"),
      Buffer.from('{"path":"src/other.nr","content":"x"}\n').toString("base64"),
      marker("SOURCES_GZIP_BASE64_END"),
    ].join("\n");

    const result = await finishJob({
      compileLog: `${COMPILE_LOG}\n${printed}\n${readerOutput(Buffer.from('{"other":true}\n'))}`,
      readerLog: `${printed}\n${readerOutput()}`,
    });

    expect(result).toMatchObject({
      status: "success",
      artifactJson: ARTIFACT_JSON,
      commitHash: COMMIT_HASH,
      aztecVersion: "v6.1.0",
      sourceFiles: SOURCE_FILES,
    });
    expect(mocks.listSourcesAt).toHaveBeenCalledWith({
      githubUrl: "https://github.com/example/aztec-token",
      commitHash: COMMIT_HASH,
      subPath: "contracts/main",
      budgetBytes: MAX_JOB_LOG_BYTES - Buffer.byteLength(`${ARTIFACT_JSON}\n`),
      signal: expect.any(AbortSignal) as unknown,
    });
    const sha256 = createHash("sha256").update(ARTIFACT_JSON).digest("hex");
    expect(loggedLines()).toContain(
      `Published success result for jobId=${String(result.jobId)}: commit ${COMMIT_HASH}, 2 source files, artifact ${ARTIFACT_JSON.length} characters, sha256 ${sha256.slice(0, 16)}`,
    );
  });

  it("publishes the artifact carrying the job's nonce, not another complete one in its log", async () => {
    const other = Buffer.from('{"block":"other"}');

    const result = await finishJob({
      compileLog: COMPILE_LOG,
      readerLog: [
        ...readerBlock(other, NONCE).map((line) =>
          line.replace(`:${NONCE}===`, "==="),
        ),
        ...readerBlock(other, "cd".repeat(16)),
        readerOutput(),
      ].join("\n"),
    });

    expect(result).toMatchObject({
      status: "success",
      artifactJson: ARTIFACT_JSON,
    });
  });

  it("publishes a failed job's logs without its reader nonce", async () => {
    const result = await finishJob(
      { compileLog: COMPILE_LOG, readerLog: incompleteReaderOutput() },
      "failed",
    );

    expect(result.compileOutput).toContain("===ARTIFACT_GZIP_BASE64_START:===");
    expect(result.compileOutput).not.toContain(NONCE);
  });

  it("fails a recovered job without a pinned commit or reader nonce as INTERNAL, succeeded or failed, reading nothing", async () => {
    jobManager = await import("../../src/svcs/job-manager/index.js");
    const recovered = (overrides: Partial<JobState>): JobState => {
      const jobId = randomUUID();
      return {
        ...request({ jobId }),
        backendJobName: `compile-${jobId}`,
        aztecVersion: "v6.0.0",
        compilerImage: "contract-compiler:6.0.0",
        createdAt: new Date(),
        commitHash: COMMIT_HASH,
        readerNonce: NONCE,
        finished: { status: "succeeded", at: new Date() },
        ...overrides,
      };
    };
    const jobs = [
      recovered({ commitHash: undefined }),
      recovered({ readerNonce: undefined }),
      recovered({
        commitHash: undefined,
        readerNonce: undefined,
        finished: { status: "failed", at: new Date() },
      }),
    ];
    mocks.backend.recoverActiveJobs.mockResolvedValue(jobs);
    await jobManager.recoverActiveJobs();

    jobManager.startJobPoller();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(publishedResults()).toEqual(
      jobs.map(({ jobId }): unknown =>
        expect.objectContaining({
          jobId,
          status: "compilation_failed",
          failureStage: "INTERNAL",
          compileOutput: expect.stringContaining(jobId) as unknown,
        }),
      ),
    );
    expect(mocks.backend.readLogs).not.toHaveBeenCalled();
    expect(mocks.backend.getFailureReason).not.toHaveBeenCalled();
    expect(mocks.listSourcesAt).not.toHaveBeenCalled();
  });

  // Imported per test: each test's job manager loads these modules afresh.
  const listing = () => import("../../src/svcs/job-manager/source-listing.js");
  it.each([
    {
      failure: "the remote no longer serves the commit",
      error: async () => new (await listing()).CommitUnavailable("not served"),
      failureStage: "CHECKOUT",
      compileOutput: `Could not fetch commit ${COMMIT_HASH} again to list its sources`,
    },
    {
      failure: "the listing refuses a path",
      error: async () =>
        new (await listing()).SourceListingRefused(
          "A source file's path holds a backslash.",
        ),
      failureStage: "SOURCE_EXTRACTION",
      compileOutput: "A source file's path holds a backslash.",
    },
    {
      failure: "the sources pass what is left of the bound",
      error: async () =>
        new (
          await import("../../src/svcs/job-manager/job-output.js")
        ).JobOutputTooLarge("over"),
      failureStage: "SOURCE_EXTRACTION",
      compileOutput:
        "The compile job's output is larger than 16 MiB, the most this service reads.",
    },
    {
      failure: "the fetch fails otherwise",
      error: () =>
        Promise.resolve(
          new Error("git fetch exited with 128: synthetic-internal-marker"),
        ),
      failureStage: "INTERNAL",
      compileOutput: undefined,
    },
  ])(
    "fails a succeeded job at $failureStage when $failure",
    async ({ error, failureStage, compileOutput }) => {
      mocks.listSourcesAt.mockRejectedValue(await error());

      const result = await finishJob({
        compileLog: COMPILE_LOG,
        readerLog: readerOutput(),
      });

      expect(result).toMatchObject({
        status: "compilation_failed",
        failureStage,
      });
      expect(result).not.toHaveProperty("sourceFiles");
      expect(result.compileOutput).toBe(
        compileOutput ??
          `The compile job failed because of an internal error (job id ${String(result.jobId)}). Please try again later.`,
      );
    },
  );

  describe("a read missing the end of the job's log", () => {
    const complete = readerOutput();
    const incomplete = incompleteReaderOutput();

    /** Fakes the waits between reads and the clock too, starts the poller and runs its first poll. */
    const firstPoll = async () => {
      vi.useRealTimers();
      vi.useFakeTimers({
        toFake: [
          "setInterval",
          "clearInterval",
          "setTimeout",
          "clearTimeout",
          "Date",
        ],
      });
      jobManager?.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    };

    /** Runs the first poll and the whole wait budget out. */
    const runReads = async () => {
      await firstPoll();
      await vi.advanceTimersByTimeAsync(
        jobManager?.INCOMPLETE_OUTPUT_WAIT_MS ?? 0,
      );
    };

    /** The delays the job manager logged before reading again. */
    const loggedDelays = () =>
      loggedLines().flatMap((line) => {
        const delay = /reading it again in (\d+) ms$/.exec(line)?.[1];
        return delay === undefined ? [] : [Number(delay)];
      });

    /** A started job the backend reports finished, whose first read is incomplete. */
    const waitingJob = async () => {
      const handler = await subscribedHandler();
      const event = request();
      await handler.cb(event, noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      mocks.backend.readLogs
        .mockResolvedValueOnce({
          compileLog: COMPILE_LOG,
          readerLog: incomplete,
        })
        .mockResolvedValueOnce({
          compileLog: COMPILE_LOG,
          readerLog: complete,
        });
      await firstPoll();
      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(1);
      return { handler, event };
    };

    it("reads once more and publishes before shutting down during a wait", async () => {
      await waitingJob();

      await jobManager?.jobManagerService.shutdown();

      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(2);
      expect(publishedResults()).toEqual([
        expect.objectContaining({
          status: "success",
          artifactJson: ARTIFACT_JSON,
        }),
      ]);
    });

    // The next start recovers the job, so failing it here would fail it early.
    it("publishes nothing for a job whose read is still incomplete at shutdown", async () => {
      await waitingJob();
      mocks.backend.readLogs.mockReset().mockResolvedValue({
        compileLog: COMPILE_LOG,
        readerLog: incomplete,
      });

      await jobManager?.jobManagerService.shutdown();

      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(1);
      expect(publishedResults()).toEqual([]);
      expect(loggedLines()).toContainEqual(
        expect.stringMatching(/so it is left for the next start to recover$/),
      );
    });

    it("publishes a job found finished once shutdown began, before shutdown resolves", async () => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      const status = Promise.withResolvers<string>();
      mocks.backend.checkStatus.mockReturnValue(status.promise);
      mocks.backend.readLogs.mockResolvedValue({
        compileLog: COMPILE_LOG,
        readerLog: complete,
      });
      let shutDown = false;
      const publishedAfterShutdown: boolean[] = [];
      mocks.publishMessage.mockImplementation(() => {
        publishedAfterShutdown.push(shutDown);
        return Promise.resolve();
      });
      await firstPoll();

      const shutdown = jobManager?.jobManagerService
        .shutdown()
        .then(() => (shutDown = true));
      // The status arrives after shutdown had every chance to resolve.
      await vi.advanceTimersByTimeAsync(0);
      status.resolve("succeeded");
      await shutdown;

      expect(publishedAfterShutdown).toEqual([false]);
      expect(publishedResults()).toEqual([
        expect.objectContaining({ status: "success" }),
      ]);
    });

    it("stops waiting for a stalled read once the drain limit passes", async () => {
      const handler = await subscribedHandler();
      const event = request();
      await handler.cb(event, noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      const read = Promise.withResolvers<{ readerLog: string }>();
      mocks.backend.readLogs.mockReturnValue(read.promise);
      await firstPoll();
      let shutDown = false;

      const shutdown = jobManager?.jobManagerService
        .shutdown()
        .then(() => (shutDown = true));
      await vi.advanceTimersByTimeAsync(
        (jobManager?.SHUTDOWN_DRAIN_MS ?? 0) - 1,
      );
      expect(shutDown).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await shutdown;

      expect(loggedLines()).toContain(
        `Job manager shut down with polls still under way; unpublished finished jobs: ${event.jobId}`,
      );
      // Lets the poll settle, so the next shutdown does not wait for it.
      read.resolve({ readerLog: complete });
      await vi.advanceTimersByTimeAsync(0);
    });

    /** A started job the backend reports succeeded, whose sources `list` lists. */
    const listingJob = async (
      list: (args: { signal: AbortSignal }) => unknown,
    ) => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      mocks.backend.readLogs.mockResolvedValue({
        compileLog: COMPILE_LOG,
        readerLog: complete,
      });
      mocks.listSourcesAt.mockImplementation(list);
      await firstPoll();
      expect(mocks.listSourcesAt).toHaveBeenCalledTimes(1);
    };

    it("finishes a listing under way once shutdown begins, publishing before shutdown resolves", async () => {
      const listing = Promise.withResolvers<typeof SOURCE_FILES>();
      let listingSignal: AbortSignal | undefined;
      await listingJob(({ signal }) => {
        listingSignal = signal;
        return listing.promise;
      });

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(
        (jobManager?.SHUTDOWN_DRAIN_MS ?? 0) - 1,
      );
      expect(listingSignal?.aborted).toBe(false);
      listing.resolve(SOURCE_FILES);
      await shutdown;

      expect(publishedResults()).toEqual([
        expect.objectContaining({
          status: "success",
          sourceFiles: SOURCE_FILES,
        }),
      ]);
    });

    it("leaves a job for the next start when the drain ends while its sources are listed", async () => {
      await listingJob(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () =>
              reject(signal.reason as Error),
            );
          }),
      );

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(jobManager?.SHUTDOWN_DRAIN_MS ?? 0);
      await shutdown;
      await vi.advanceTimersByTimeAsync(0);

      expect(publishedResults()).toEqual([]);
      expect(loggedLines()).toContainEqual(
        expect.stringMatching(/it is left for the next start to recover$/),
      );
    });

    it("publishes nothing for a failed job whose log read ends after the drain", async () => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("failed");
      mocks.backend.getFailureReason.mockResolvedValue("exit code 1");
      const read = Promise.withResolvers<{ compileLog: string }>();
      mocks.backend.readLogs.mockReturnValue(read.promise);
      await firstPoll();
      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(1);

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(jobManager?.SHUTDOWN_DRAIN_MS ?? 0);
      await shutdown;
      read.resolve({ compileLog: COMPILE_LOG });
      await vi.advanceTimersByTimeAsync(0);

      expect(publishedResults()).toEqual([]);
      expect(loggedLines()).toContainEqual(
        expect.stringMatching(/it is left for the next start to recover$/),
      );
    });

    it("starts a new job while a finished one waits to read again", async () => {
      vi.stubEnv("MAX_CONCURRENT_JOBS", "1");
      const { handler } = await waitingJob();

      await handler.cb(request(), noHeartbeat);

      expect(mocks.backend.launch).toHaveBeenCalledTimes(2);
      expect(publishedResults()).toEqual([]);
    });

    it("acknowledges a redelivered request whose finished job waits to read again", async () => {
      const { handler, event } = await waitingJob();

      await handler.cb(event, noHeartbeat);
      await vi.advanceTimersByTimeAsync(
        jobManager?.INCOMPLETE_OUTPUT_FIRST_DELAY_MS ?? 0,
      );

      expect(mocks.execFile).toHaveBeenCalledTimes(4);
      expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
      expect(publishedResults()).toEqual([
        expect.objectContaining({ jobId: event.jobId, status: "success" }),
      ]);
    });

    it("publishes what a later read returns", async () => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      mocks.backend.readLogs
        .mockResolvedValueOnce({
          compileLog: COMPILE_LOG,
          readerLog: incomplete,
        })
        .mockResolvedValueOnce({
          compileLog: COMPILE_LOG,
          readerLog: complete,
        });

      await runReads();

      expect(publishedResults()).toEqual([
        expect.objectContaining({
          status: "success",
          artifactJson: ARTIFACT_JSON,
        }),
      ]);
      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(2);
      expect(loggedLines()).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^Incomplete output for jobId=\S+ on read 1, 0 s after the job finished \(.+\); reading it again in 5000 ms$/,
          ),
          expect.stringMatching(
            /^Read the artifact of jobId=\S+ on read 2, 5 s after the job finished$/,
          ),
        ]),
      );
    });

    it("fails the job as an internal failure only once its wait budget has passed", async () => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      mocks.backend.readLogs.mockResolvedValue({
        compileLog: COMPILE_LOG,
        readerLog: incomplete,
      });
      const budget = jobManager?.INCOMPLETE_OUTPUT_WAIT_MS ?? 0;

      await firstPoll();
      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(publishedResults()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      const [result] = publishedResults();
      expect(publishedResults()).toHaveLength(1);
      expect(result).toMatchObject({
        status: "compilation_failed",
        failureStage: "INTERNAL",
        error: "Internal compilation error",
        compileOutput: `The compile job failed because of an internal error (job id ${String(result?.jobId)}). Please try again later.`,
      });
      expect(result).not.toHaveProperty("artifactJson");
      // Doubling to its cap, the last wait cut short at the budget.
      const delays = loggedDelays();
      expect(delays.slice(0, 5)).toEqual([
        5_000, 10_000, 20_000, 40_000, 60_000,
      ]);
      expect(Math.max(...delays)).toBe(60_000);
      expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(budget);
      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(delays.length + 1);
      expect(loggedLines()).toContainEqual(
        expect.stringContaining(
          `still on read ${delays.length + 1}, ${budget / 1000} s after the job finished`,
        ),
      );
    });

    // What a job recovered after a restart in the middle of its wait gets.
    it("waits only for what is left of the budget since the backend's finish time", async () => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      const left = 30_000;
      let finishedAt: Date | undefined;
      mocks.backend.readLogs.mockImplementation(() =>
        Promise.resolve({
          compileLog: COMPILE_LOG,
          readerLog: incomplete,
          // Fixed at the first read: the clock is faked from here on.
          finishedAt: (finishedAt ??= new Date(
            Date.now() - (jobManager?.INCOMPLETE_OUTPUT_WAIT_MS ?? 0) + left,
          )),
        }),
      );

      await firstPoll();
      await vi.advanceTimersByTimeAsync(left - 1);
      expect(publishedResults()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      expect(publishedResults()).toEqual([
        expect.objectContaining({ failureStage: "INTERNAL" }),
      ]);
      expect(loggedDelays()).toEqual([5_000, 10_000, 15_000]);
    });

    /** Fakes timers and the clock, and recovers one finished job with `left` of its budget at the first poll's read. */
    const recoveredFinishedJob = async (left: number) => {
      vi.useRealTimers();
      vi.useFakeTimers({
        toFake: [
          "setInterval",
          "clearInterval",
          "setTimeout",
          "clearTimeout",
          "Date",
        ],
      });
      jobManager = await import("../../src/svcs/job-manager/index.js");
      const event = request();
      mocks.backend.recoverActiveJobs.mockResolvedValue([
        {
          ...event,
          backendJobName: `compile-${event.jobId}`,
          aztecVersion: "v6.0.0",
          compilerImage: "contract-compiler:6.0.0",
          createdAt: new Date(),
          commitHash: COMMIT_HASH,
          readerNonce: NONCE,
          finished: {
            status: "succeeded",
            at: new Date(
              Date.now() +
                POLL_INTERVAL_MS -
                jobManager.INCOMPLETE_OUTPUT_WAIT_MS +
                left,
            ),
          },
        },
      ]);
      await jobManager.recoverActiveJobs();
      return { manager: jobManager, event };
    };

    it("reads a recovered finished job by the status and time recovery saw, through failed reads", async () => {
      const left = 30_000;
      const { manager, event } = await recoveredFinishedJob(left);
      mocks.backend.checkStatus.mockResolvedValue("failed");
      // Every read fails, so no read gives a finish time.
      mocks.backend.readLogs.mockResolvedValue({});

      manager.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + left);

      expect(mocks.backend.checkStatus).not.toHaveBeenCalled();
      expect(publishedResults()).toEqual([
        expect.objectContaining({
          jobId: event.jobId,
          failureStage: "INTERNAL",
        }),
      ]);
      expect(loggedDelays()).toEqual([5_000, 10_000, 15_000]);
    });

    it("fails a job whose budget passed even when shutdown began during its read", async () => {
      const { manager, event } = await recoveredFinishedJob(0);
      let shutdown: Promise<void> | undefined;
      mocks.backend.readLogs.mockImplementation(() => {
        shutdown ??= manager.jobManagerService.shutdown();
        return Promise.resolve({ readerLog: incomplete });
      });

      manager.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await shutdown;

      expect(publishedResults()).toEqual([
        expect.objectContaining({
          jobId: event.jobId,
          failureStage: "INTERNAL",
        }),
      ]);
    });

    it("starts a new job while recovered finished jobs wait for a poll", async () => {
      const handler = await subscribedHandler();
      mocks.backend.recoverActiveJobs.mockResolvedValue(
        ["a", "b", "c"].map((jobId) => ({
          jobId,
          finished: { status: "succeeded", at: new Date() },
        })),
      );
      await jobManager?.recoverActiveJobs();

      await handler.cb(request(), noHeartbeat);

      expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
      expect(publishedResults()).toEqual([]);
    });

    it("publishes a job left at shutdown with 5 s of its budget, on a start 2 minutes later", async () => {
      const handler = await subscribedHandler();
      const event = request();
      await handler.cb(event, noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      let finishedAt: Date | undefined;
      mocks.backend.readLogs.mockImplementation(() =>
        Promise.resolve({
          readerLog: incomplete,
          // Fixed at the first read: the clock is faked from here on.
          finishedAt: (finishedAt ??= new Date(
            Date.now() - (jobManager?.INCOMPLETE_OUTPUT_WAIT_MS ?? 0) + 5_000,
          )),
        }),
      );
      await firstPoll();
      await jobManager?.jobManagerService.shutdown();
      expect(publishedResults()).toEqual([]);
      const reads = mocks.backend.readLogs.mock.calls.length;

      vi.setSystemTime(Date.now() + 2 * 60_000);
      vi.resetModules();
      jobManager = await import("../../src/svcs/job-manager/index.js");
      mocks.backend.recoverActiveJobs.mockImplementation((since: Date) =>
        Promise.resolve(
          finishedAt && finishedAt >= since
            ? [
                {
                  ...event,
                  backendJobName: `compile-${event.jobId}`,
                  aztecVersion: "v6.0.0",
                  compilerImage: "contract-compiler:6.0.0",
                  createdAt: finishedAt,
                  commitHash: COMMIT_HASH,
                  readerNonce: NONCE,
                  finished: { status: "succeeded", at: finishedAt },
                },
              ]
            : [],
        ),
      );
      await jobManager.recoverActiveJobs();
      jobManager.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      const [since] = mocks.backend.recoverActiveJobs.mock.calls[0] as [Date];
      expect(since.getTime()).toBe(
        Date.now() -
          POLL_INTERVAL_MS -
          jobManager.INCOMPLETE_OUTPUT_WAIT_MS -
          jobManager.RECOVERY_RESTART_ALLOWANCE_MS,
      );
      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(reads + 1);
      expect(publishedResults()).toEqual([
        expect.objectContaining({
          jobId: event.jobId,
          failureStage: "INTERNAL",
        }),
      ]);
    });

    it.each([
      [
        "whose log is over the read limit",
        { readerLog: incomplete, overLimit: true },
      ],
      [
        "whose artifact is over the bound once decompressed",
        { readerLog: readerOutput(Buffer.alloc(MAX_JOB_LOG_BYTES + 1, " ")) },
      ],
    ])("fails a job %s at once, as too large", async (_, logs: JobLogs) => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      mocks.backend.readLogs.mockResolvedValue({
        compileLog: COMPILE_LOG,
        ...logs,
      });

      await firstPoll();

      expect(publishedResults()).toEqual([
        expect.objectContaining({
          status: "compilation_failed",
          failureStage: "SOURCE_EXTRACTION",
          compileOutput:
            "The compile job's output is larger than 16 MiB, the most this service reads.",
        }),
      ]);
      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(1);
    });

    /** Started jobs the backend reports finished, the one named `failed` as failed. */
    const finishedJobs = async (count: number, failed?: number) => {
      const handler = await subscribedHandler();
      const events = Array.from({ length: count }, () => request());
      for (const event of events) {
        await handler.cb(event, noHeartbeat);
      }
      mocks.backend.checkStatus.mockImplementation((state: { jobId: string }) =>
        Promise.resolve(
          state.jobId === events[failed ?? -1]?.jobId ? "failed" : "succeeded",
        ),
      );
      mocks.backend.getFailureReason.mockResolvedValue("exit code 1");
      return events.map(({ jobId }) => jobId);
    };

    it("reads one finished job's log at a time, across overlapping polls", async () => {
      const [first, failed, last] = await finishedJobs(3, 1);
      const firstRead = Promise.withResolvers<JobLogs>();
      const firstPublication = Promise.withResolvers<undefined>();
      const failedPublication = Promise.withResolvers<undefined>();
      mocks.backend.readLogs
        .mockReturnValueOnce(firstRead.promise)
        .mockResolvedValue({ compileLog: COMPILE_LOG, readerLog: complete });
      mocks.publishMessage
        .mockReturnValueOnce(firstPublication.promise)
        .mockReturnValueOnce(failedPublication.promise);

      // Each poll holds on one job; the next one reaches the next job.
      // Soft checks, so the held calls are always let go.
      await firstPoll();
      await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
      expect.soft(mocks.backend.readLogs).toHaveBeenCalledTimes(1);
      // A failure reason reads no log, so it is not held back.
      expect.soft(mocks.backend.getFailureReason).toHaveBeenCalledTimes(1);
      firstRead.resolve({ compileLog: COMPILE_LOG, readerLog: complete });
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(mocks.backend.readLogs).toHaveBeenCalledTimes(1);
      firstPublication.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(mocks.backend.readLogs).toHaveBeenCalledTimes(2);
      failedPublication.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(3);
      expect(publishedResults().map(({ jobId }) => jobId)).toEqual([
        first,
        failed,
        last,
      ]);
    });

    it("reads another job while one waits to read again", async () => {
      const [waiting, other] = await finishedJobs(2);
      const firstRead = Promise.withResolvers<JobLogs>();
      mocks.backend.readLogs.mockImplementation((state: { jobId: string }) =>
        state.jobId === waiting &&
        mocks.backend.readLogs.mock.calls.length === 1
          ? firstRead.promise
          : Promise.resolve({ compileLog: COMPILE_LOG, readerLog: complete }),
      );

      // The first read ends between polls, so its wait outlasts the next poll.
      await firstPoll();
      await vi.advanceTimersByTimeAsync(2_000);
      firstRead.resolve({ compileLog: COMPILE_LOG, readerLog: incomplete });
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1_000);

      expect(publishedResults().map(({ jobId }) => jobId)).toEqual([other]);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(publishedResults().map(({ jobId }) => jobId)).toEqual([
        other,
        waiting,
      ]);
    });

    it("reads no job whose turn comes after shutdown stopped waiting, and publishes none after it", async () => {
      const [held, failed, last] = await finishedJobs(3, 1);
      const heldRead = Promise.withResolvers<JobLogs>();
      mocks.backend.readLogs.mockReturnValueOnce(heldRead.promise);
      await firstPoll();
      await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(jobManager?.SHUTDOWN_DRAIN_MS ?? 0);
      await shutdown;
      heldRead.resolve({ compileLog: COMPILE_LOG, readerLog: complete });
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.backend.readLogs).toHaveBeenCalledTimes(1);
      expect(publishedResults()).toEqual([]);
      for (const jobId of [held, failed, last]) {
        expect(loggedLines()).toContain(
          `Shut down before jobId=${jobId} was published; it is left for the next start to recover`,
        );
      }
    });

    it("reads the next job once a Kubernetes log read that never settles reaches its deadline", async () => {
      const { createK8sBackend } = await vi.importActual<
        typeof import("../../src/svcs/job-manager/backends/k8s.js")
      >("../../src/svcs/job-manager/backends/k8s.js");
      const k8s = createK8sBackend();
      await k8s.init();
      mocks.backend.readLogs.mockImplementation((state: JobState) =>
        k8s.readLogs(state),
      );
      const [hung, next] = await finishedJobs(2);
      // Each job's pod is named after its job id.
      mocks.k8s.listNamespacedPod.mockImplementation(
        ({ labelSelector }: { labelSelector: string }) =>
          Promise.resolve({
            items: [{ metadata: { name: labelSelector.split("=")[1] } }],
          }),
      );
      const hungRead = Promise.withResolvers<string>();
      mocks.k8s.readNamespacedPodLog.mockImplementation(
        ({ name, container }: { name: string; container: string }) =>
          name === hung
            ? hungRead.promise
            : Promise.resolve(container === "reader" ? complete : ""),
      );
      mocks.k8s.readNamespacedPod.mockResolvedValue({ status: {} });
      const podsRead = () =>
        mocks.k8s.readNamespacedPodLog.mock.calls.map(
          (call) => (call[0] as { name: string }).name,
        );

      // Soft checks, so the hung read is always let go.
      await firstPoll();
      await vi.advanceTimersByTimeAsync(LOG_READ_DEADLINE_MS - 1);
      expect.soft(podsRead()).toEqual([hung, hung]);
      await vi.advanceTimersByTimeAsync(1);
      expect.soft(podsRead()).toContain(next);
      expect.soft(publishedResults().map(({ jobId }) => jobId)).toEqual([next]);
      hungRead.resolve("");
      await vi.advanceTimersByTimeAsync(0);
    });

    it("handles each job once while polls overlap during a wait", async () => {
      const handler = await subscribedHandler();
      const waiting = request();
      const other = request();
      await handler.cb(waiting, noHeartbeat);
      await handler.cb(other, noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      let waitingReads = 0;
      mocks.backend.readLogs.mockImplementation((state: { jobId: string }) =>
        Promise.resolve({
          compileLog: COMPILE_LOG,
          readerLog:
            state.jobId === waiting.jobId && waitingReads++ === 0
              ? incomplete
              : complete,
        }),
      );

      // The first poll waits on `waiting` before it reaches `other`, which the next poll handles.
      await runReads();

      expect(
        publishedResults()
          .map(({ jobId }) => jobId)
          .sort(),
      ).toEqual([waiting.jobId, other.jobId].sort());
    });
  });
});
