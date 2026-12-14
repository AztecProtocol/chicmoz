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
  MAX_JOB_OUTPUT_BYTES,
} from "../../src/svcs/job-manager/backend.js";
import { LOG_READ_DEADLINE_MS } from "../../src/svcs/job-manager/backends/deadline.js";
import { buildCompileScript } from "../../src/svcs/job-manager/scripts.js";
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
    fetchArtifact: vi.fn(),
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
// Every result goes to the one topic; calls are recorded as (topic, result).
vi.mock("../../src/svcs/message-bus/index.js", () => ({
  publishResult: (result: unknown): unknown =>
    mocks.publishMessage("COMPILE_SOURCE_RESULT_EVENT", result),
}));
vi.mock("@chicmoz-pkg/message-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chicmoz-pkg/message-bus")>()),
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
 * Starts a job, lets the backend report it finished with `logs` (and, when it
 * succeeded, the artifact `fetchArtifact` returns), and returns the one result
 * published for it; a later poll must not report it again.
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
/** The artifact file as a job delivers it. */
const ARTIFACT = Buffer.from(`${ARTIFACT_JSON}\n`);
const SOURCE_FILES = [
  { path: "Nargo.toml", content: '[package]\nname = "token"\n' },
  { path: "src/main.nr", content: "contract Token {\r\n\tfn f() {}\r\n}" },
];

const NONCE = "ab".repeat(16);
const marker = (name: string) => `===${name}:${NONCE}===`;

/** The Kubernetes reader's output of `artifact`, its markers carrying NONCE. */
const readerOutput = (artifact = ARTIFACT) =>
  readerBlock(artifact, NONCE).join("\n");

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
  mocks.backend.fetchArtifact.mockResolvedValue(ARTIFACT);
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
      buildCompileScript(event.subPath),
      expect.any(AbortSignal),
    );
    const [, compileScript] = mocks.backend.launch.mock.calls[0] as [
      unknown,
      string,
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
      buildCompileScript("contracts/main"),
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

  it.each([
    ["with no log events", {}],
    [
      "whose log reads as another failure",
      {
        compileLog:
          "===STAGE:COMPILE===\nnargo\n===STAGE:RESULT_UPLOAD===\nResult upload failed: synthetic-bucket-host",
      },
    ],
  ])(
    "fails a job whose result upload failed (exit code 75) as INTERNAL with the fixed text, over its reason and log, %s",
    async (_, logs: JobLogs) => {
      // A reason that alone reads as an image pull failure.
      mocks.backend.getFailureReason.mockResolvedValue(
        "CannotPullContainerError: synthetic",
      );

      const result = await finishJob({ ...logs, exitCode: 75 }, "failed");

      expect(result).toMatchObject({
        status: "compilation_failed",
        failureStage: "INTERNAL",
        compileOutput: `The compile job failed because of an internal error (job id ${String(result.jobId)}). Please try again later.`,
      });
      expect(JSON.stringify(result)).not.toContain("synthetic-bucket-host");
    },
  );

  it("fails a job the platform stopped as INTERNAL with the fixed text, not by the stage its log reached", async () => {
    mocks.backend.getFailureReason.mockResolvedValue(
      "Your Spot Task was interrupted.",
    );

    const result = await finishJob(
      {
        compileLog: "===STAGE:CLONE===\nCloning repository...",
        exitCode: 137,
        platformStopped: true,
      },
      "failed",
    );

    expect(result).toMatchObject({
      status: "compilation_failed",
      failureStage: "INTERNAL",
      error: "Internal compilation error",
      compileOutput: `The compile job failed because of an internal error (job id ${String(result.jobId)}). Please try again later.`,
    });
  });
});

describe("a job whose status cannot be read", () => {
  it("stays active and publishes its result once a read finds it, reading no failure for it", async () => {
    // What a failure would publish: the stage a running job's log reached.
    mocks.backend.getFailureReason.mockResolvedValue("unknown failure");
    mocks.backend.readLogs.mockResolvedValue({ compileLog: COMPILE_LOG });
    const handler = await subscribedHandler();
    const event = request();
    await handler.cb(event, noHeartbeat);
    mocks.backend.checkStatus
      .mockResolvedValueOnce("unknown")
      .mockResolvedValueOnce("unknown")
      .mockResolvedValue("succeeded");

    jobManager?.startJobPoller();
    await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
    expect(publishedResults()).toEqual([]);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await vi.waitFor(() => expect(mocks.publishMessage).toHaveBeenCalled());

    expect(publishedResults()).toEqual([
      expect.objectContaining({ jobId: event.jobId, status: "success" }),
    ]);
    expect(mocks.backend.getFailureReason).not.toHaveBeenCalled();
    expect(mocks.backend.readLogs).not.toHaveBeenCalled();
  });

  it("starts no read of its status while one is under way, across overlapping polls", async () => {
    const handler = await subscribedHandler();
    const event = request();
    await handler.cb(event, noHeartbeat);
    const stalled = Promise.withResolvers<string>();
    mocks.backend.checkStatus
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValue("unknown");

    jobManager?.startJobPoller();
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS);
    expect(mocks.backend.checkStatus).toHaveBeenCalledTimes(1);
    // The stalled read found the job: no later read can overtake it.
    stalled.resolve("succeeded");
    await vi.waitFor(() => expect(mocks.publishMessage).toHaveBeenCalled());

    expect(publishedResults()).toEqual([
      expect.objectContaining({ jobId: event.jobId, status: "success" }),
    ]);
  });

  it("fails a job its backend no longer has as internal at once, reading nothing of it and not waiting for another job's log read", async () => {
    const handler = await subscribedHandler();
    const [failed, gone] = [request(), request()];
    await handler.cb(failed, noHeartbeat);
    await handler.cb(gone, noHeartbeat);
    mocks.backend.checkStatus.mockImplementation((state: JobState) =>
      Promise.resolve(state.jobId === failed.jobId ? "failed" : "gone"),
    );
    mocks.backend.getFailureReason.mockResolvedValue("exit code 1");
    // The failed job's log read holds the turn until the end.
    const logRead = Promise.withResolvers<JobLogs>();
    mocks.backend.readLogs.mockReturnValue(logRead.promise);

    jobManager?.startJobPoller();
    await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
    await vi.waitFor(() => expect(mocks.publishMessage).toHaveBeenCalled());

    expect(publishedResults()).toEqual([
      expect.objectContaining({
        jobId: gone.jobId,
        status: "compilation_failed",
        failureStage: "INTERNAL",
      }),
    ]);
    expect(mocks.backend.getFailureReason.mock.calls).toEqual([
      [expect.objectContaining({ jobId: failed.jobId })],
    ]);
    expect(mocks.backend.readLogs.mock.calls).toEqual([
      [expect.objectContaining({ jobId: failed.jobId })],
    ]);
    logRead.resolve({ compileLog: COMPILE_LOG });
  });

  it("fails it as internal once no read has found it for the limit in a row, reading nothing of it, and polls it no more", async () => {
    const handler = await subscribedHandler();
    const event = request();
    await handler.cb(event, noHeartbeat);
    let status = "unknown";
    mocks.backend.checkStatus.mockImplementation(() => Promise.resolve(status));
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "performance"],
    });
    const limit = jobManager?.STATUS_UNKNOWN_LIMIT_MS ?? 0;
    jobManager?.startJobPoller();

    // Unknown from the first poll to the limit's, short of it by one poll; a
    // read that finds the job starts the count again.
    await vi.advanceTimersByTimeAsync(limit);
    status = "running";
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    status = "unknown";
    await vi.advanceTimersByTimeAsync(limit);
    expect(publishedResults()).toEqual([]);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(publishedResults()).toEqual([
      expect.objectContaining({
        jobId: event.jobId,
        status: "compilation_failed",
        failureStage: "INTERNAL",
        compileOutput: `The compile job failed because of an internal error (job id ${event.jobId}). Please try again later.`,
      }),
    ]);
    expect(loggedLines()).toContainEqual(
      expect.stringContaining(
        `Failing jobId=${event.jobId} as internal: no read of its status succeeded for`,
      ),
    );
    expect(mocks.backend.getFailureReason).not.toHaveBeenCalled();
    expect(mocks.backend.readLogs).not.toHaveBeenCalled();
    expect(mocks.backend.fetchArtifact).not.toHaveBeenCalled();

    const reads = mocks.backend.checkStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(mocks.backend.checkStatus).toHaveBeenCalledTimes(reads);
    expect(publishedResults()).toHaveLength(1);
  });
});

describe("job completion", () => {
  it("publishes the fetched artifact, the resolved commit and the git listing, and reads no log, whatever the logs hold", async () => {
    const other = readerOutput(Buffer.from('{"other":true}\n'));

    const result = await finishJob({
      compileLog: `${COMPILE_LOG}\n${other}`,
      readerLog: other,
    });

    expect(result).toMatchObject({
      status: "success",
      artifactJson: ARTIFACT_JSON,
      commitHash: COMMIT_HASH,
      aztecVersion: "v6.1.0",
      sourceFiles: SOURCE_FILES,
    });
    expect(mocks.backend.readLogs).not.toHaveBeenCalled();
    expect(mocks.listSourcesAt).toHaveBeenCalledWith({
      githubUrl: "https://github.com/example/aztec-token",
      commitHash: COMMIT_HASH,
      subPath: "contracts/main",
      budgetBytes: MAX_JOB_OUTPUT_BYTES - ARTIFACT.length,
      signal: expect.any(AbortSignal) as unknown,
    });
    const sha256 = createHash("sha256").update(ARTIFACT_JSON).digest("hex");
    expect(loggedLines()).toContain(
      `Published success result for jobId=${String(result.jobId)}: commit ${COMMIT_HASH}, 2 source files, artifact ${ARTIFACT_JSON.length} characters, sha256 ${sha256.slice(0, 16)}`,
    );
  });

  it("publishes a failed job's logs without its reader nonce", async () => {
    const result = await finishJob(
      {
        compileLog: COMPILE_LOG,
        readerLog: readerOutput().split(marker("READER_CHECK_START"))[0],
      },
      "failed",
    );

    expect(result.compileOutput).toContain("===ARTIFACT_GZIP_BASE64_START:===");
    expect(result.compileOutput).not.toContain(NONCE);
  });

  it("fails a recovered job without a pinned commit as INTERNAL, succeeded or failed, reading nothing", async () => {
    jobManager = await import("../../src/svcs/job-manager/index.js");
    const recovered = (status: "succeeded" | "failed"): JobState => {
      const jobId = randomUUID();
      return {
        ...request({ jobId }),
        backendJobName: `compile-${jobId}`,
        aztecVersion: "v6.0.0",
        compilerImage: "contract-compiler:6.0.0",
        createdAt: new Date(),
        finished: { status, at: new Date() },
      };
    };
    const jobs = [recovered("succeeded"), recovered("failed")];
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
    expect(mocks.backend.fetchArtifact).not.toHaveBeenCalled();
    expect(mocks.backend.readLogs).not.toHaveBeenCalled();
    expect(mocks.backend.getFailureReason).not.toHaveBeenCalled();
    expect(mocks.listSourcesAt).not.toHaveBeenCalled();
  });

  // Imported per test: each test's job manager loads these modules afresh.
  const listing = () => import("../../src/svcs/job-manager/source-listing.js");
  const jobOutput = () => import("../../src/svcs/job-manager/job-output.js");
  const TOO_LARGE =
    "The compile job's output is larger than 16 MiB, the most this service reads.";
  it.each([
    {
      failure: "the artifact is missing or not readable",
      fetch: async () => new (await jobOutput()).JobOutputMissing("missing"),
      failureStage: "INTERNAL",
    },
    {
      failure: "the artifact is over the bound",
      fetch: async () => new (await jobOutput()).JobOutputTooLarge("over"),
      failureStage: "SOURCE_EXTRACTION",
      compileOutput: TOO_LARGE,
    },
    {
      failure: "the remote no longer serves the commit",
      list: async () => new (await listing()).CommitUnavailable("not served"),
      failureStage: "CHECKOUT",
      compileOutput: `Could not fetch commit ${COMMIT_HASH} again to list its sources`,
    },
    {
      failure: "the listing refuses a path",
      list: async () =>
        new (await listing()).SourceListingRefused(
          "A source file's path holds a backslash.",
        ),
      failureStage: "SOURCE_EXTRACTION",
      compileOutput: "A source file's path holds a backslash.",
    },
    {
      failure: "the sources pass what is left of the bound",
      list: async () => new (await jobOutput()).JobOutputTooLarge("over"),
      failureStage: "SOURCE_EXTRACTION",
      compileOutput: TOO_LARGE,
    },
    {
      failure: "the fetch of the commit fails otherwise",
      list: () =>
        Promise.resolve(
          new Error("git fetch exited with 128: synthetic-internal-marker"),
        ),
      failureStage: "INTERNAL",
    },
  ] as {
    failure: string;
    fetch?: () => Promise<Error>;
    list?: () => Promise<Error>;
    failureStage: string;
    compileOutput?: string;
  }[])(
    "fails a succeeded job at $failureStage when $failure",
    async ({ fetch, list, failureStage, compileOutput }) => {
      if (fetch) {
        mocks.backend.fetchArtifact.mockRejectedValue(await fetch());
      }
      if (list) {
        mocks.listSourcesAt.mockRejectedValue(await list());
      }

      const result = await finishJob({});

      expect(result).toMatchObject({
        status: "compilation_failed",
        failureStage,
      });
      expect(result).not.toHaveProperty("sourceFiles");
      expect(result.compileOutput).toBe(
        compileOutput ??
          `The compile job failed because of an internal error (job id ${String(result.jobId)}). Please try again later.`,
      );
      expect(JSON.stringify(result)).not.toContain("synthetic-internal-marker");
      expect(mocks.backend.readLogs).not.toHaveBeenCalled();
    },
  );

  describe("a result that could not be read or published", () => {
    const RETRY_MS = 60_000;
    const WINDOW_MS = 40 * 60_000;
    const unavailable = () => Promise.reject(new Error("broker unavailable"));

    beforeEach(() => {
      vi.useRealTimers();
      vi.useFakeTimers({
        toFake: [
          "setInterval",
          "clearInterval",
          "setTimeout",
          "clearTimeout",
          "Date",
          "performance",
        ],
      });
    });

    /** Started jobs the backend reports `status`, with the first poll run. */
    const finished = async (
      status: "succeeded" | "failed",
      count = 1,
    ): Promise<string[]> => {
      mocks.backend.getFailureReason.mockResolvedValue("exit code 1");
      mocks.backend.readLogs.mockResolvedValue({ compileLog: COMPILE_LOG });
      const handler = await subscribedHandler();
      const events = Array.from({ length: count }, () => request());
      for (const event of events) {
        await handler.cb(event, noHeartbeat);
      }
      mocks.backend.checkStatus.mockResolvedValue(status);
      jobManager?.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      return events.map(({ jobId }) => jobId);
    };

    it.each([
      ["succeeded", "success"],
      ["failed", "compilation_failed"],
    ] as const)(
      "publishes a %s job's result again a minute after its publication failed, and once it is taken, no more",
      async (status, published) => {
        let busUp = false;
        mocks.publishMessage.mockImplementation(() =>
          busUp ? Promise.resolve() : unavailable(),
        );
        const [jobId] = await finished(status);
        expect(mocks.publishMessage).toHaveBeenCalledTimes(1);
        busUp = true;

        await vi.advanceTimersByTimeAsync(RETRY_MS - POLL_INTERVAL_MS);
        expect(mocks.publishMessage).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
        const [first, again] = publishedResults();
        expect(first).toMatchObject({ jobId, status: published });
        expect(again).toEqual(first);
        await vi.advanceTimersByTimeAsync(5 * RETRY_MS);
        expect(mocks.publishMessage).toHaveBeenCalledTimes(2);
        expect(mocks.backend.checkStatus).toHaveBeenCalledTimes(1);
      },
    );

    it("publishes a succeeded job's success a minute after its artifact read failed", async () => {
      mocks.backend.fetchArtifact.mockRejectedValueOnce(
        new Error("socket hang up"),
      );
      const [jobId] = await finished("succeeded");
      expect(publishedResults()).toEqual([]);

      await vi.advanceTimersByTimeAsync(RETRY_MS + POLL_INTERVAL_MS);

      expect(mocks.backend.fetchArtifact).toHaveBeenCalledTimes(2);
      expect(publishedResults()).toEqual([
        expect.objectContaining({ jobId, status: "success" }),
      ]);
    });

    it("retries each waiting job at most once a minute, starting one try per poll", async () => {
      mocks.publishMessage.mockImplementation(unavailable);
      const jobIds = await finished("failed", 3);
      const tries = () => mocks.publishMessage.mock.calls.length;
      expect(tries()).toBe(3);

      // All three are due a minute after the first poll, at 65 s.
      await vi.advanceTimersByTimeAsync(RETRY_MS - POLL_INTERVAL_MS);
      expect(tries()).toBe(3);
      const perPoll: number[] = [];
      for (let poll = 0; poll < 15; poll++) {
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
        perPoll.push(tries());
      }

      expect(perPoll).toEqual([4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 8, 9]);
      expect(publishedResults().map(({ jobId }) => jobId)).toEqual([
        ...jobIds,
        ...jobIds,
        ...jobIds,
      ]);
    });

    it("gives up a job with nothing left to send without taking a due job's try", async () => {
      jobManager = await import("../../src/svcs/job-manager/index.js");
      mocks.backend.getFailureReason.mockResolvedValue("exit code 1");
      mocks.backend.readLogs.mockResolvedValue({ compileLog: COMPILE_LOG });
      // Two whose window ends at 60 s, before a third due at 65 s.
      const recovered = [39, 39, 30].map((minutesAgo) => ({
        ...request(),
        backendJobName: `compile-${minutesAgo}`,
        aztecVersion: "v6.0.0",
        compilerImage: "contract-compiler:6.0.0",
        createdAt: new Date(),
        commitHash: COMMIT_HASH,
        finished: {
          status: "failed",
          at: new Date(Date.now() - minutesAgo * 60_000),
        },
      }));
      mocks.backend.recoverActiveJobs.mockResolvedValue(recovered);
      mocks.publishMessage.mockImplementation(unavailable);
      await jobManager.recoverActiveJobs();
      jobManager.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      mocks.publishMessage.mockResolvedValue(undefined);

      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(publishedResults().map(({ jobId }) => jobId)).toEqual([
        ...recovered.map(({ jobId }) => jobId),
        recovered[2]?.jobId,
      ]);
      expect(
        loggedLines().filter((line) => line.startsWith("Gave up publishing")),
      ).toHaveLength(2);
    });

    it("shuts down without waiting for jobs whose result waits for a try", async () => {
      mocks.publishMessage.mockImplementation(unavailable);
      await finished("failed");
      let shutDown = false;

      void jobManager?.jobManagerService
        .shutdown()
        .then(() => (shutDown = true));
      await vi.advanceTimersByTimeAsync(0);

      expect(shutDown).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * RETRY_MS);
      expect(mocks.publishMessage).toHaveBeenCalledTimes(1);
    });

    it("starts no try while another is under way", async () => {
      mocks.publishMessage.mockImplementation(unavailable);
      await finished("failed", 2);
      let settle!: () => void;
      mocks.publishMessage.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            settle = resolve;
          }),
      );

      await vi.advanceTimersByTimeAsync(RETRY_MS + 10 * POLL_INTERVAL_MS);
      expect(mocks.publishMessage).toHaveBeenCalledTimes(3);
      settle();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(mocks.publishMessage).toHaveBeenCalledTimes(4);
    });

    it("tries again for 40 minutes after a job finished however the wall clock steps", async () => {
      mocks.publishMessage.mockImplementation(unavailable);
      await finished("succeeded");
      vi.setSystemTime(Date.now() + 2 * WINDOW_MS);

      await vi.advanceTimersByTimeAsync(RETRY_MS + POLL_INTERVAL_MS);

      expect(publishedResults()).toEqual([
        expect.objectContaining({ status: "success" }),
        expect.objectContaining({ status: "success" }),
      ]);
    });

    it("acknowledges a redelivered request for a job whose result waits, and starts new jobs beside it", async () => {
      mocks.publishMessage.mockImplementation(unavailable);
      const handler = await subscribedHandler();
      const event = request();
      await handler.cb(event, noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("failed");
      mocks.backend.getFailureReason.mockResolvedValue("exit code 1");
      mocks.backend.readLogs.mockResolvedValue({ compileLog: COMPILE_LOG });
      jobManager?.startJobPoller();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(mocks.publishMessage).toHaveBeenCalledTimes(1);
      mocks.backend.checkStatus.mockResolvedValue("running");

      await handler.cb(event, noHeartbeat);
      for (let started = 0; started < 3; started++) {
        await handler.cb(request(), noHeartbeat);
      }

      // The redelivered one, then three new ones under MAX_CONCURRENT_JOBS.
      expect(mocks.backend.launch).toHaveBeenCalledTimes(4);
      expect(mocks.publishMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["", () => Promise.resolve()],
      [", tried once even when it cannot be published", unavailable],
    ])(
      "gives up 40 minutes after a recovered job finished, with one internal failure when only its artifact reads failed%s",
      async (_, publish) => {
        mocks.publishMessage.mockImplementation(publish);
        jobManager = await import("../../src/svcs/job-manager/index.js");
        const jobId = randomUUID();
        mocks.backend.recoverActiveJobs.mockResolvedValue([
          {
            ...request({ jobId }),
            backendJobName: `compile-${jobId}`,
            aztecVersion: "v6.0.0",
            compilerImage: "contract-compiler:6.0.0",
            createdAt: new Date(),
            commitHash: COMMIT_HASH,
            finished: {
              status: "succeeded",
              at: new Date(Date.now() - WINDOW_MS + 10 * RETRY_MS),
            },
          },
        ]);
        mocks.backend.fetchArtifact.mockRejectedValue(
          new Error("socket hang up"),
        );
        await jobManager.recoverActiveJobs();
        jobManager.startJobPoller();

        await vi.advanceTimersByTimeAsync(10 * RETRY_MS - POLL_INTERVAL_MS);
        expect(publishedResults()).toEqual([]);
        expect(mocks.backend.fetchArtifact).toHaveBeenCalledTimes(10);
        await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(5 * RETRY_MS);

        expect(publishedResults()).toEqual([
          expect.objectContaining({
            jobId,
            status: "compilation_failed",
            failureStage: "INTERNAL",
          }),
        ]);
        expect(mocks.backend.fetchArtifact).toHaveBeenCalledTimes(10);
      },
    );

    it("publishes nothing but its success, and nothing after 40 minutes, for a job whose success publication keeps failing", async () => {
      mocks.publishMessage.mockImplementation(unavailable);
      await finished("succeeded");

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 5 * RETRY_MS);

      const statuses = publishedResults().map(({ status }) => status);
      expect(new Set(statuses)).toEqual(new Set(["success"]));
      // The first try, then one a minute until 40 minutes after it.
      expect(statuses).toHaveLength(40);
      expect(loggedLines()).toContainEqual(
        expect.stringContaining("Gave up publishing the result of jobId="),
      );
    });

    // Imported per test: each test's job manager loads these modules afresh.
    const jobOutput = () => import("../../src/svcs/job-manager/job-output.js");
    const listing = () =>
      import("../../src/svcs/job-manager/source-listing.js");
    it.each([
      [
        "its artifact is then missing",
        async () =>
          mocks.backend.fetchArtifact.mockRejectedValue(
            new (await jobOutput()).JobOutputMissing("missing"),
          ),
      ],
      [
        "its artifact then reads differently",
        () =>
          Promise.resolve(
            mocks.backend.fetchArtifact.mockResolvedValue(
              Buffer.from('{"name":"Other"}'),
            ),
          ),
      ],
      [
        "its sources can then no longer be listed",
        async () =>
          mocks.listSourcesAt.mockRejectedValue(
            new (await listing()).SourceListingRefused("refused"),
          ),
      ],
    ])(
      "publishes no other result for a job whose success may have reached the broker, when %s",
      async (_, then) => {
        mocks.publishMessage.mockImplementationOnce(unavailable);
        const [jobId] = await finished("succeeded");
        await then();

        await vi.advanceTimersByTimeAsync(RETRY_MS + POLL_INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(5 * RETRY_MS);

        expect(publishedResults()).toEqual([
          expect.objectContaining({ jobId, status: "success" }),
        ]);
        expect(mocks.backend.fetchArtifact).toHaveBeenCalledTimes(2);
      },
    );

    it("publishes a success the broker refuses for its size as one failure saying so, at once", async () => {
      mocks.publishMessage.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("The request included a message larger"), {
            name: "KafkaJSProtocolError",
            type: "MESSAGE_TOO_LARGE",
          }),
        ),
      );
      const [jobId] = await finished("succeeded");
      const results = [
        expect.objectContaining({ jobId, status: "success" }),
        expect.objectContaining({
          jobId,
          status: "compilation_failed",
          failureStage: "SOURCE_EXTRACTION",
          compileOutput:
            "The compile job's result is larger than the message broker accepts.",
        }),
      ];
      expect(publishedResults()).toEqual(results);

      await vi.advanceTimersByTimeAsync(5 * RETRY_MS);
      expect(publishedResults()).toEqual(results);
    });
  });

  describe("a finished job's turn and the shutdown drain", () => {
    /** Fakes the drain timer and the clock too, starts the poller and runs its first poll. */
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

    /** A started job the backend reports succeeded, whose artifact read `fetch` answers. */
    const fetchingJob = async (
      fetch: (state: JobState, signal: AbortSignal) => Promise<Buffer>,
    ) => {
      const handler = await subscribedHandler();
      const event = request();
      await handler.cb(event, noHeartbeat);
      mocks.backend.checkStatus.mockResolvedValue("succeeded");
      mocks.backend.fetchArtifact.mockImplementation(fetch);
      await firstPoll();
      expect(mocks.backend.fetchArtifact).toHaveBeenCalledTimes(1);
      return { handler, event };
    };

    /** A fetch that ends only when its signal aborts. */
    const untilAborted = (_: JobState, signal: AbortSignal) =>
      new Promise<Buffer>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error));
      });

    it("publishes a job found finished once shutdown began, before shutdown resolves", async () => {
      const handler = await subscribedHandler();
      await handler.cb(request(), noHeartbeat);
      const status = Promise.withResolvers<string>();
      mocks.backend.checkStatus.mockReturnValue(status.promise);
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

    it("finishes an artifact read under way once shutdown begins, publishing before shutdown resolves", async () => {
      const fetched = Promise.withResolvers<Buffer>();
      let fetchSignal: AbortSignal | undefined;
      await fetchingJob((_, signal) => {
        fetchSignal = signal;
        return fetched.promise;
      });

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(
        (jobManager?.SHUTDOWN_DRAIN_MS ?? 0) - 1,
      );
      expect(fetchSignal?.aborted).toBe(false);
      fetched.resolve(ARTIFACT);
      await shutdown;

      expect(publishedResults()).toEqual([
        expect.objectContaining({ status: "success" }),
      ]);
    });

    it("leaves a job for the next start when the drain ends during its artifact read", async () => {
      const { event } = await fetchingJob(untilAborted);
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
      await vi.advanceTimersByTimeAsync(0);

      expect(publishedResults()).toEqual([]);
      expect(mocks.listSourcesAt).not.toHaveBeenCalled();
      expect(loggedLines()).toEqual(
        expect.arrayContaining([
          `Job manager shut down with polls still under way; unpublished finished jobs: ${event.jobId}`,
          `Shut down before jobId=${event.jobId} was published; it is left for the next start to recover`,
        ]),
      );
    });

    /** A started job the backend reports succeeded, whose sources `list` lists. */
    const listingJob = async (
      list: (args: { signal: AbortSignal }) => unknown,
    ) => {
      mocks.listSourcesAt.mockImplementation(list);
      await fetchingJob(() => Promise.resolve(ARTIFACT));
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

    it("starts a new job while a finished one's artifact is read", async () => {
      vi.stubEnv("MAX_CONCURRENT_JOBS", "1");
      const fetched = Promise.withResolvers<Buffer>();
      const { handler } = await fetchingJob(() => fetched.promise);

      await handler.cb(request(), noHeartbeat);

      expect(mocks.backend.launch).toHaveBeenCalledTimes(2);
      expect(publishedResults()).toEqual([]);
      fetched.resolve(ARTIFACT);
      await vi.advanceTimersByTimeAsync(0);
    });

    it("acknowledges a redelivered request whose finished job's artifact is read", async () => {
      const fetched = Promise.withResolvers<Buffer>();
      const { handler, event } = await fetchingJob(() => fetched.promise);

      await handler.cb(event, noHeartbeat);
      fetched.resolve(ARTIFACT);
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.execFile).toHaveBeenCalledTimes(4);
      expect(mocks.backend.launch).toHaveBeenCalledTimes(1);
      expect(publishedResults()).toEqual([
        expect.objectContaining({ jobId: event.jobId, status: "success" }),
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

    it("publishes a job left at shutdown on a start within the recovery look-back, by the status recovery saw", async () => {
      const { event } = await fetchingJob(untilAborted);
      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(jobManager?.SHUTDOWN_DRAIN_MS ?? 0);
      await shutdown;
      expect(publishedResults()).toEqual([]);
      const finishedAt = new Date();

      vi.setSystemTime(Date.now() + 39 * 60_000);
      vi.resetModules();
      jobManager = await import("../../src/svcs/job-manager/index.js");
      mocks.backend.checkStatus.mockReset();
      mocks.backend.fetchArtifact.mockReset().mockResolvedValue(ARTIFACT);
      mocks.backend.recoverActiveJobs.mockImplementation((since: Date) =>
        Promise.resolve(
          finishedAt >= since
            ? [
                {
                  ...event,
                  backendJobName: `compile-${event.jobId}`,
                  aztecVersion: "v6.0.0",
                  compilerImage: "contract-compiler:6.0.0",
                  createdAt: finishedAt,
                  commitHash: COMMIT_HASH,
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
        Date.now() - POLL_INTERVAL_MS - jobManager.RECOVERY_LOOKBACK_MS,
      );
      expect(jobManager.RECOVERY_LOOKBACK_MS).toBe(40 * 60_000);
      expect(mocks.backend.checkStatus).not.toHaveBeenCalled();
      expect(publishedResults()).toEqual([
        expect.objectContaining({ jobId: event.jobId, status: "success" }),
      ]);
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
      mocks.backend.readLogs.mockResolvedValue({ compileLog: COMPILE_LOG });
      return events.map(({ jobId }) => jobId);
    };

    /** How many artifacts and failed jobs' logs were read. */
    const reads = () =>
      mocks.backend.fetchArtifact.mock.calls.length +
      mocks.backend.readLogs.mock.calls.length;

    it("reads one finished job's output at a time, across overlapping polls", async () => {
      const [first, failed, last] = await finishedJobs(3, 1);
      const firstRead = Promise.withResolvers<Buffer>();
      const firstPublication = Promise.withResolvers<undefined>();
      const failedPublication = Promise.withResolvers<undefined>();
      mocks.backend.fetchArtifact
        .mockReturnValueOnce(firstRead.promise)
        .mockResolvedValue(ARTIFACT);
      mocks.publishMessage
        .mockReturnValueOnce(firstPublication.promise)
        .mockReturnValueOnce(failedPublication.promise);

      // Each poll holds on one job; the next one reaches the next job.
      // Soft checks, so the held calls are always let go.
      await firstPoll();
      await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
      expect.soft(reads()).toBe(1);
      // A failure reason reads no log, so it is not held back.
      expect.soft(mocks.backend.getFailureReason).toHaveBeenCalledTimes(1);
      firstRead.resolve(ARTIFACT);
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(reads()).toBe(1);
      firstPublication.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(reads()).toBe(2);
      failedPublication.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);

      expect(reads()).toBe(3);
      expect(publishedResults().map(({ jobId }) => jobId)).toEqual([
        first,
        failed,
        last,
      ]);
    });

    it("reads the next job only once the failure a read ended in is published", async () => {
      await finishedJobs(2);
      const { JobOutputMissing } = await import(
        "../../src/svcs/job-manager/job-output.js"
      );
      const publication = Promise.withResolvers<undefined>();
      mocks.backend.fetchArtifact
        .mockRejectedValueOnce(new JobOutputMissing("missing"))
        .mockResolvedValue(ARTIFACT);
      mocks.publishMessage.mockReturnValueOnce(publication.promise);

      await firstPoll();
      await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
      expect.soft(reads()).toBe(1);
      publication.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);

      expect(reads()).toBe(2);
    });

    it("publishes no failure in place of a success the broker refuses once the drain ended", async () => {
      const publication = Promise.withResolvers<undefined>();
      mocks.publishMessage.mockReturnValueOnce(publication.promise);
      await fetchingJob(() => Promise.resolve(ARTIFACT));

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(jobManager?.SHUTDOWN_DRAIN_MS ?? 0);
      await shutdown;
      publication.reject(
        Object.assign(new Error("larger than the broker accepts"), {
          type: "MESSAGE_TOO_LARGE",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(publishedResults()).toEqual([
        expect.objectContaining({ status: "success" }),
      ]);
    });

    it("reads no job whose turn comes after shutdown stopped waiting, and publishes none after it", async () => {
      const [held, failed, last] = await finishedJobs(3, 1);
      const heldRead = Promise.withResolvers<Buffer>();
      mocks.backend.fetchArtifact.mockReturnValueOnce(heldRead.promise);
      await firstPoll();
      await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);

      const shutdown = jobManager?.jobManagerService.shutdown();
      await vi.advanceTimersByTimeAsync(jobManager?.SHUTDOWN_DRAIN_MS ?? 0);
      await shutdown;
      heldRead.resolve(ARTIFACT);
      await vi.advanceTimersByTimeAsync(0);

      expect(reads()).toBe(1);
      expect(publishedResults()).toEqual([]);
      for (const jobId of [held, failed, last]) {
        expect(loggedLines()).toContain(
          `Shut down before jobId=${jobId} was published; it is left for the next start to recover`,
        );
      }
    });

    it("reads the next job once a Kubernetes artifact read that never settles reaches its deadline", async () => {
      const { createK8sBackend } = await vi.importActual<
        typeof import("../../src/svcs/job-manager/backends/k8s.js")
      >("../../src/svcs/job-manager/backends/k8s.js");
      const k8s = createK8sBackend();
      await k8s.init();
      mocks.backend.fetchArtifact.mockImplementation(
        (state: JobState, signal: AbortSignal) =>
          k8s.fetchArtifact(state, signal),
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
        ({ name }: { name: string }) =>
          name === hung ? hungRead.promise : Promise.resolve(readerOutput()),
      );
      const podsRead = () =>
        mocks.k8s.readNamespacedPodLog.mock.calls.map(
          (call) => (call[0] as { name: string }).name,
        );

      // Soft checks, so the hung read is always let go.
      await firstPoll();
      await vi.advanceTimersByTimeAsync(LOG_READ_DEADLINE_MS - 1);
      expect.soft(podsRead()).toEqual([hung]);
      await vi.advanceTimersByTimeAsync(1);
      expect.soft(podsRead()).toContain(next);
      // The cut-off read is tried again later.
      expect.soft(publishedResults()).toEqual([
        expect.objectContaining({
          jobId: next,
          status: "success",
          artifactJson: ARTIFACT_JSON,
        }),
      ]);
      hungRead.resolve("");
      await vi.advanceTimersByTimeAsync(0);
    });
  });
});
