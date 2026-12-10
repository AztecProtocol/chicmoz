import {
  type RegisterJobDefinitionCommandInput,
  type SubmitJobCommandInput,
} from "@aws-sdk/client-batch";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type JobState,
  MAX_JOB_LOG_BYTES,
} from "../../src/svcs/job-manager/backend.js";
import {
  BATCH_OVERRIDES_LIMIT,
  REQUEST_DEADLINE_MS,
  createAwsBatchBackend,
} from "../../src/svcs/job-manager/backends/aws-batch.js";
import { LOG_READ_DEADLINE_MS } from "../../src/svcs/job-manager/backends/deadline.js";
import { createK8sBackend } from "../../src/svcs/job-manager/backends/k8s.js";
import { MAX_SUB_PATH_LENGTH } from "../../src/svcs/job-manager/inputs.js";
import {
  OUTPUT_LINE_LENGTH,
  parseArtifactLog,
} from "../../src/svcs/job-manager/job-output.js";
import { jobName } from "../../src/svcs/job-manager/naming.js";
import {
  buildCompileScript,
  buildOutputCleanup,
  buildReaderScript,
} from "../../src/svcs/job-manager/scripts.js";
import { readerBlock } from "./reader-output.js";

const mocks = vi.hoisted(() => {
  // environment.ts parses these at import; the aws-batch backend refuses to start without them.
  process.env.AWS_BATCH_JOB_QUEUE = "compile-queue";
  process.env.AWS_BATCH_EXECUTION_ROLE_ARN =
    "arn:aws:iam::000000000000:role/compile";
  return {
    createNamespacedJob: vi.fn(),
    listNamespacedJob: vi.fn(),
    listNamespacedPod: vi.fn(),
    readNamespacedPod: vi.fn(),
    readNamespacedPodLog: vi.fn(),
    batchSend: vi.fn(),
    logsSend: vi.fn(),
    awsClientConfigs: [] as unknown[],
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
        listNamespacedJob: mocks.listNamespacedJob,
        listNamespacedPod: mocks.listNamespacedPod,
        readNamespacedPod: mocks.readNamespacedPod,
        readNamespacedPodLog: mocks.readNamespacedPodLog,
      };
    }
  },
}));
vi.mock("@aws-sdk/client-batch", () => {
  class Command {
    constructor(readonly input: unknown) {}
  }
  return {
    BatchClient: class {
      constructor(config: unknown) {
        mocks.awsClientConfigs.push(config);
      }
      send = mocks.batchSend;
    },
    DescribeJobDefinitionsCommand: class DescribeJobDefinitionsCommand extends Command {},
    DescribeJobsCommand: class DescribeJobsCommand extends Command {},
    ListJobsCommand: class ListJobsCommand extends Command {},
    RegisterJobDefinitionCommand: class RegisterJobDefinitionCommand extends Command {},
    SubmitJobCommand: class SubmitJobCommand extends Command {},
  };
});
vi.mock("@aws-sdk/client-cloudwatch-logs", () => ({
  CloudWatchLogsClient: class {
    constructor(config: unknown) {
      mocks.awsClientConfigs.push(config);
    }
    send = mocks.logsSend;
  },
  GetLogEventsCommand: class {},
}));

const githubUrl = "https://github.com/example/aztec-token";
const gitRef = "release/v1";
const subPath = "contracts/main";
const commitHash = "0123456789abcdef0123456789abcdef01234567";

const jobState = (): JobState => {
  const jobId = randomUUID();
  return {
    jobId,
    backendJobName: jobName(jobId),
    contractClassId: `0x${"ab".repeat(32)}`,
    version: 1,
    githubUrl,
    gitRef,
    subPath,
    commitHash,
    aztecVersion: "v6.0.0",
    compilerImage: "contract-compiler:6.0.0",
    createdAt: new Date(),
  };
};

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@localhost",
};

/** Every argument logged so far. */
const loggedCalls = () =>
  Object.values(mocks.logger).map((log) => log.mock.calls);

/** A reader nonce as the job manager draws one. */
const nonce = () => randomBytes(16).toString("hex");

const scripts = {
  compileScript: "compile-script",
  readerScript: "reader-script",
};

/** The signal of a request still owned by this consumer. */
const running = new AbortController().signal;

/** The script a Batch job's command carries, unpacked. */
const unpackedScript = (command: string | undefined): string | undefined => {
  const packed =
    /^script=\$\(node -e '[^']*' ([A-Za-z0-9+/=]+)\) && exec \/bin\/sh -c "\$script"$/.exec(
      command ?? "",
    )?.[1];
  return packed && gunzipSync(Buffer.from(packed, "base64")).toString("utf8");
};

/** Answers the Batch calls a launch makes, and `extra` by command name. */
const stubBatch = (extra: Record<string, unknown> = {}) =>
  mocks.batchSend.mockImplementation(
    (command: { constructor: { name: string } }) => {
      const name = command.constructor.name;
      const response = {
        DescribeJobDefinitionsCommand: { jobDefinitions: [] },
        RegisterJobDefinitionCommand: {
          jobDefinitionArn: "arn:job-definition",
        },
        SubmitJobCommand: { jobId: "batch-job" },
        ...extra,
      }[name];
      return response
        ? Promise.resolve(response)
        : Promise.reject(new Error(`unexpected ${name}`));
    },
  );

/** Inputs of every `commandName` sent to Batch so far. */
const sentInputs = <Input>(commandName: string): Input[] =>
  mocks.batchSend.mock.calls
    .map(
      ([command]) => command as { constructor: { name: string }; input: Input },
    )
    .filter((command) => command.constructor.name === commandName)
    .map((command) => command.input);

/** Dotted paths of every string in `value` that contains `needle`. */
const pathsContaining = (value: unknown, needle: string, at = ""): string[] => {
  if (typeof value === "string") {
    return value.includes(needle) ? [at] : [];
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) =>
      pathsContaining(child, needle, at ? `${at}.${key}` : key),
    );
  }
  return [];
};

const K8S_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

describe("job naming", () => {
  it("names a job after its id within Kubernetes name rules", () => {
    const id = randomUUID();
    const names = [
      [jobName(id), `compile-${id}`],
      [jobName(id.toUpperCase()), `compile-${id}`],
      [jobName(`${id}_${id}`), `compile-${`${id}${id}`.slice(0, 40)}`],
    ];
    for (const [name, expected] of names) {
      expect(name).toBe(expected);
      expect(name).toMatch(K8S_NAME);
      expect(name.length).toBeLessThanOrEqual(63);
    }
  });
});

describe("compile script", () => {
  it("clones, checks out and enters the repository through the job's environment", () => {
    const commands = buildCompileScript(subPath).split(" && ");
    expect(commands).toEqual(
      expect.arrayContaining([
        `git clone "$GIT_URL" /workspace/repo`,
        `git checkout --detach "$GIT_COMMIT"`,
        `cd "/workspace/repo/$SUB_PATH"`,
      ]),
    );
    for (const value of [githubUrl, subPath]) {
      expect(commands.filter((command) => command.includes(value))).toEqual([]);
    }
    expect(buildCompileScript().split(" && ")).toContain("cd /workspace/repo");
  });

  // Only real git shows which commits a clone's branches and tags hold.
  it.skipIf(process.platform !== "linux")(
    "checks out only a commit the repository's branches or tags hold, and verifies it",
    () => {
      const commands = buildCompileScript().split(" && ");
      const checkout = commands
        .slice(
          commands.indexOf(`git clone "$GIT_URL" /workspace/repo`),
          commands.findIndex((command) =>
            command.startsWith(`if [ "$(git rev-parse HEAD)"`),
          ) + 1,
        )
        .join(" && ");
      const origin = mkdtempSync(join(tmpdir(), "chicmoz-origin-"));
      const work = mkdtempSync(join(tmpdir(), "chicmoz-checkout-"));
      try {
        const git = (...args: string[]) =>
          spawnSync("git", args, {
            cwd: origin,
            env: GIT_ENV,
            encoding: "utf8",
          }).stdout.trim();
        git("init", "--quiet", "--initial-branch", "main");
        git("commit", "--quiet", "--allow-empty", "-m", "first");
        const historical = git("rev-parse", "HEAD");
        git("commit", "--quiet", "--allow-empty", "-m", "tip");
        const pullOnly = git(
          "commit-tree",
          "-p",
          "HEAD",
          "-m",
          "pull request",
          git("rev-parse", "HEAD^{tree}"),
        );
        git("update-ref", "refs/pull/1/head", pullOnly);

        let clones = 0;
        const run = (url: string, commit: string) => {
          const repo = join(work, String(clones++));
          return spawnSync(
            "/bin/sh",
            ["-c", checkout.replaceAll("/workspace/repo", repo)],
            {
              env: { ...GIT_ENV, GIT_URL: url, GIT_COMMIT: commit },
              encoding: "utf8",
            },
          );
        };

        const behindTip = run(`file://${origin}`, historical);
        expect(behindTip.status, behindTip.stderr).toBe(0);
        // A local path copies the whole object store, the pull request's too.
        for (const url of [`file://${origin}`, origin]) {
          const refused = run(url, pullOnly);
          expect(refused.status).toBe(1);
          expect(refused.stdout).toContain(
            `Commit ${pullOnly} is not on a branch or tag of the repository`,
          );
        }
        const otherHead = run(`file://${origin}`, "main");
        expect(otherHead.status).toBe(1);
        expect(otherHead.stdout).toContain(
          "The checked-out commit is not main",
        );
      } finally {
        rmSync(origin, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
      }
    },
  );

  // GNU find, as in the compiler image; BSD find has no -printf.
  it.skipIf(process.platform !== "linux")(
    "empties every committed output directory before compiling, and keeps sources",
    () => {
      const commands = buildCompileScript(subPath).split(" && ");
      const cleanup = commands.indexOf(`rm -f "$OUTPUT_DIRS_LIST"`);
      const compile = commands.findIndex((command) =>
        command.startsWith("node "),
      );
      expect(cleanup).toBeGreaterThan(-1);
      expect(compile).toBeGreaterThan(cleanup);

      const root = realpathSync(
        mkdtempSync(join(tmpdir(), "chicmoz-cleanup-")),
      );
      const outside = mkdtempSync(join(tmpdir(), "chicmoz-outside-"));
      try {
        const write = (relative: string, content = "{}") => {
          mkdirSync(dirname(join(root, relative)), { recursive: true });
          writeFileSync(join(root, relative), content);
        };
        // Nested workspaces: nargo builds into the outermost one.
        write("outer/Nargo.toml", "['workspace']\nmembers = ['ws/member']\n");
        write("outer/target/stale.json");
        write("outer/ws/Nargo.toml", '  [workspace]\nmembers = ["member"]\n');
        write("outer/ws/target/stale.json");
        write("outer/ws/member/Nargo.toml", '[package]\nname = "member"\n');
        write("outer/ws/member/target/stale.json");
        write("outer/ws/member/src/target/mod.nr", "");
        write("linked/target/stale.json");
        symlinkSync(
          "../outer/ws/member/Nargo.toml",
          join(root, "linked/Nargo.toml"),
        );
        mkdirSync(join(root, "line\n"));
        write("linksrc/Nargo.toml", '[package]\nname = "linksrc"\n');
        write("linksrc/elsewhere.txt", "");
        mkdirSync(join(root, "linksrc/src"));
        symlinkSync("../elsewhere.txt", join(root, "linksrc/src/main.nr"));
        symlinkSync(outside, join(root, "escape"));
        mkdirSync(join(root, "outer/ws/member/docs"));
        symlinkSync("../src", join(root, "outer/ws/member/docs/latest"));
        write("linkdir/Nargo.toml", '[package]\nname = "linkdir"\n');
        mkdirSync(join(root, "linkdir/src"));
        symlinkSync("../../outer/ws/member/src", join(root, "linkdir/src/lib"));

        const cleanupIn = (dir: string) =>
          spawnSync(
            "sh",
            [
              "-c",
              `${buildOutputCleanup(root)} && echo "$COMPILE_DIR|$WORKSPACE_ROOT"`,
            ],
            { cwd: join(root, dir), encoding: "utf8" },
          );

        const run = cleanupIn("outer/ws/member");
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout.trim().split("\n").at(-1)).toBe(
          `${root}/outer/ws/member|${root}/outer`,
        );
        expect(
          [
            "outer/target",
            "outer/ws/target",
            "outer/ws/member/target",
            "linked/target",
          ].filter((dir) => existsSync(join(root, dir))),
        ).toEqual([]);
        expect(
          existsSync(join(root, "outer/ws/member/src/target/mod.nr")),
        ).toBe(true);
        const refused = (dir: string, reason: string) => {
          const stopped = cleanupIn(dir);
          expect(stopped.status).toBe(1);
          expect(stopped.stdout).toContain(reason);
        };
        refused("line\n", "holds a line break");
        refused("escape", "outside the checkout");
        refused("linksrc", "symbolic link");
        refused("linkdir", "symbolic link");
        write("src/pkg/Nargo.toml", '[package]\nname = "pkg"\n');
        mkdirSync(join(root, "src/pkg/docs"));
        symlinkSync("../../../outer", join(root, "src/pkg/docs/latest"));
        const underSrc = cleanupIn("src/pkg");
        expect(underSrc.status, underSrc.stdout).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});

describe("job spec", () => {
  it("passes the repository inputs to a Kubernetes job only as environment values, and the reader's nonce to the reader alone", async () => {
    const backend = createK8sBackend();
    await backend.init();
    const state = { ...jobState(), readerNonce: nonce() };

    await backend.launch(state, scripts, running);

    expect(mocks.createNamespacedJob).toHaveBeenCalledTimes(1);
    const [{ body: job }] = mocks.createNamespacedJob.mock.calls[0] as [
      { body: { metadata: { name: string } } },
    ];
    expect(job.metadata.name).toBe(state.backendJobName);
    expect(pathsContaining(job, githubUrl).sort()).toEqual([
      "metadata.annotations.chicmoz/github-url",
      "spec.template.spec.initContainers.0.env.1.value",
    ]);
    expect(pathsContaining(job, commitHash)).toEqual([
      "spec.template.spec.initContainers.0.env.3.value",
    ]);
    expect(pathsContaining(job, gitRef)).toEqual([]);
    expect(pathsContaining(job, subPath)).toEqual([
      "spec.template.spec.initContainers.0.env.4.value",
    ]);
    expect(pathsContaining(job, state.readerNonce)).toEqual([
      "spec.template.spec.containers.0.env.0.value",
    ]);
    expect(pathsContaining(loggedCalls(), state.readerNonce)).toEqual([]);
    expect(job).toMatchObject({
      spec: {
        template: {
          spec: {
            initContainers: [
              {
                command: ["/bin/sh", "-c"],
                args: [scripts.compileScript],
                env: [
                  { name: "NARGO_HOME" },
                  { name: "GIT_URL", value: githubUrl },
                  { name: "AZTEC_VERSION" },
                  { name: "GIT_COMMIT", value: commitHash },
                  { name: "SUB_PATH", value: subPath },
                ],
              },
            ],
            containers: [
              { command: ["/bin/sh", "-c"], args: [scripts.readerScript] },
            ],
          },
        },
      },
    });
  });

  it("passes the repository inputs to an AWS Batch job only as environment values and tags, and the reader's nonce only as an environment value", async () => {
    stubBatch();
    const backend = createAwsBatchBackend();
    await backend.init();
    const state = { ...jobState(), readerNonce: nonce() };

    await backend.launch(state, scripts, running);

    const submits = sentInputs<SubmitJobCommandInput>("SubmitJobCommand");
    expect(submits).toHaveLength(1);
    const [input] = submits;
    expect(unpackedScript(input.containerOverrides?.command?.[0])).toBe(
      `set -e\nreader_nonce="$READER_NONCE"\nunset READER_NONCE\nmkdir -p /output /workspace\n${scripts.compileScript} || exit 1\nREADER_NONCE="$reader_nonce"\n${scripts.readerScript}`,
    );
    expect(input).toMatchObject({
      jobName: state.backendJobName,
      containerOverrides: {
        command: [expect.any(String)],
        environment: [
          { name: "NARGO_HOME" },
          { name: "GIT_URL", value: githubUrl },
          { name: "AZTEC_VERSION" },
          { name: "GIT_COMMIT", value: commitHash },
          { name: "SUB_PATH", value: subPath },
          { name: "READER_NONCE", value: state.readerNonce },
        ],
      },
    });
    expect(pathsContaining(input, state.readerNonce)).toEqual([
      "containerOverrides.environment.5.value",
    ]);
    expect(pathsContaining(loggedCalls(), state.readerNonce)).toEqual([]);
    expect(pathsContaining(input, githubUrl).sort()).toEqual([
      "containerOverrides.environment.1.value",
      "tags.chicmoz-github-url",
    ]);
    expect(pathsContaining(input, commitHash)).toEqual([
      "containerOverrides.environment.3.value",
    ]);
    expect(pathsContaining(input, gitRef)).toEqual([]);
    expect(pathsContaining(input, subPath)).toEqual([
      "containerOverrides.environment.4.value",
    ]);
  });

  it("keeps an AWS Batch job's container overrides within Batch's limit for the longest accepted inputs", async () => {
    stubBatch();
    const backend = createAwsBatchBackend();
    await backend.init();
    // The URL must clone, so GitHub's longest owner and repository names (and
    // its wiki form) bound it; the version is `v` and Docker's longest tag.
    const state = {
      ...jobState(),
      githubUrl: `https://github.com/${"o".repeat(39)}/${"r".repeat(100)}.wiki.git/`,
      aztecVersion: `v${"0".repeat(128)}`,
      subPath: "s/".repeat(MAX_SUB_PATH_LENGTH / 2),
      readerNonce: nonce(),
    };

    await backend.launch(
      state,
      {
        compileScript: buildCompileScript(state.subPath),
        readerScript: buildReaderScript(),
      },
      running,
    );

    const [input] = sentInputs<SubmitJobCommandInput>(
      "SubmitJobCommand",
    ).filter((sent) => sent.jobName === state.backendJobName);
    // 1 KiB is left for what Batch adds: the container's name and its own variables.
    expect(
      JSON.stringify(input?.containerOverrides).length,
    ).toBeLessThanOrEqual(BATCH_OVERRIDES_LIMIT - 1024);
  });

  it("neither creates nor logs a Kubernetes job once the signal has aborted", async () => {
    const backend = createK8sBackend();
    await backend.init();
    const state = jobState();
    const created = mocks.createNamespacedJob.mock.calls.length;
    const membership = new AbortController();
    const lost = new Error("member lost its partition");
    membership.abort(lost);

    await expect(
      backend.launch(state, scripts, membership.signal),
    ).rejects.toBe(lost);
    expect(mocks.createNamespacedJob).toHaveBeenCalledTimes(created);
    expect(mocks.logger.info.mock.calls.join("\n")).not.toContain(state.jobId);
  });

  it("registers no AWS Batch job definition and submits no job once the signal aborts", async () => {
    stubBatch();
    const answer = mocks.batchSend.getMockImplementation()!;
    const lookup = Promise.withResolvers<void>();
    mocks.batchSend.mockImplementation(
      (command: { constructor: { name: string } }) =>
        command.constructor.name === "DescribeJobDefinitionsCommand"
          ? lookup.promise.then(() => answer(command) as unknown)
          : (answer(command) as unknown),
    );
    const backend = createAwsBatchBackend();
    await backend.init();
    // A fresh image, so the launch looks its job definition up.
    const state = {
      ...jobState(),
      compilerImage: `contract-compiler:${randomUUID()}`,
    };
    const membership = new AbortController();
    const lost = new Error("member lost its partition");

    // Aborted while its job definition is looked up.
    const launching = backend.launch(state, scripts, membership.signal);
    membership.abort(lost);
    lookup.resolve();

    await expect(launching).rejects.toBe(lost);
    expect(
      sentInputs<RegisterJobDefinitionCommandInput>(
        "RegisterJobDefinitionCommand",
      ).filter(
        (input) => input.containerProperties?.image === state.compilerImage,
      ),
    ).toEqual([]);
    expect(
      sentInputs<SubmitJobCommandInput>("SubmitJobCommand").filter(
        (input) => input.jobName === state.backendJobName,
      ),
    ).toEqual([]);

    // Aborted before it starts.
    mocks.batchSend.mockClear();
    await expect(
      backend.launch(
        { ...state, compilerImage: `contract-compiler:${randomUUID()}` },
        scripts,
        membership.signal,
      ),
    ).rejects.toBe(lost);
    expect(mocks.batchSend).not.toHaveBeenCalled();
  });
});

describe("memory kill", () => {
  it("reads a Kubernetes memory kill from a container's terminated reason", async () => {
    mocks.listNamespacedPod.mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPodLog.mockResolvedValue("");
    mocks.readNamespacedPod.mockResolvedValue({
      status: {
        initContainerStatuses: [
          { state: { terminated: { reason: "OOMKilled" } } },
        ],
      },
    });
    const backend = createK8sBackend();
    await backend.init();

    expect(await backend.readLogs(jobState())).toMatchObject({
      outOfMemory: true,
    });
  });

  it("reads an AWS Batch memory kill from the container's reason", async () => {
    stubBatch({
      DescribeJobsCommand: {
        jobs: [
          {
            status: "FAILED",
            container: {
              reason: "OutOfMemoryError: Container killed due to memory usage",
            },
          },
        ],
      },
    });
    const backend = createAwsBatchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, scripts, running);

    expect(await backend.readLogs(state)).toMatchObject({ outOfMemory: true });
  });
});

describe("AWS Batch logs", () => {
  it.each([
    ["after the compile's output and other complete blocks", true, true],
    ["at the start of the log", false, true],
    ["missing, with only other complete blocks", true, false],
  ])(
    "starts the reader's log at the block carrying the job's nonce: %s",
    async (_, compiled, arrived) => {
      const stoppedAt = Date.UTC(2026, 0, 1);
      stubBatch({
        DescribeJobsCommand: {
          jobs: [
            {
              status: "SUCCEEDED",
              stoppedAt,
              container: { logStreamName: "stream" },
            },
          ],
        },
      });
      const state = { ...jobState(), readerNonce: nonce() };
      const block = (artifact: string, readerNonce: string) =>
        readerBlock(Buffer.from(artifact), readerNonce);
      const own = block('{"block":"own"}', state.readerNonce);
      const events = [
        ...(compiled
          ? [
              "===STAGE:COMPILE===",
              ...block('{"block":"unmarked"}', state.readerNonce).map((line) =>
                line.replace(`:${state.readerNonce}===`, "==="),
              ),
              ...block('{"block":"other"}', nonce()),
              "Done.",
            ]
          : []),
        ...(arrived ? own : []),
      ].map((message) => ({ message }));
      // A page ends the read when it returns the token it was given.
      mocks.logsSend
        .mockResolvedValueOnce({
          events: events.slice(0, 3),
          nextForwardToken: "a",
        })
        .mockResolvedValueOnce({
          events: events.slice(3),
          nextForwardToken: "b",
        })
        .mockResolvedValueOnce({ events: [], nextForwardToken: "b" });
      const backend = createAwsBatchBackend();
      await backend.init();
      await backend.launch(state, scripts, running);

      const { compileLog, readerLog, finishedAt } =
        await backend.readLogs(state);
      expect(finishedAt).toEqual(new Date(stoppedAt));
      expect(mocks.logger.info).toHaveBeenCalledWith(
        `Read ${events.length} log events in 3 pages for jobId=${state.jobId}`,
      );
      if (!arrived) {
        expect(readerLog).toBeUndefined();
        return;
      }
      expect(readerLog).toBe(own.join("\n"));
      expect(compileLog?.endsWith("Done.") ?? !compiled).toBe(true);
      expect(parseArtifactLog(readerLog ?? "", state.readerNonce)).toEqual(
        Buffer.from('{"block":"own"}'),
      );
    },
  );
});

describe("job log size", () => {
  const MiB = "x".repeat(1024 * 1024);

  it("stops reading a Batch job's log past the limit, fetching no further page", async () => {
    stubBatch({
      DescribeJobsCommand: {
        jobs: [{ status: "SUCCEEDED", container: { logStreamName: "stream" } }],
      },
    });
    const pages = MAX_JOB_LOG_BYTES / MiB.length + 1;
    mocks.logsSend.mockReset();
    for (let page = 1; page <= pages; page++) {
      mocks.logsSend.mockResolvedValueOnce({
        events: [{ message: MiB }],
        nextForwardToken: `t${page}`,
      });
    }
    const backend = createAwsBatchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, scripts, running);

    expect(await backend.readLogs(state)).toMatchObject({ overLimit: true });
    // With each event's overhead counted, the last full MiB no longer fits.
    expect(mocks.logsSend).toHaveBeenCalledTimes(pages - 1);
  });

  it("stops a Batch read that keeps handing out tokens, as a failed read", async () => {
    stubBatch({
      DescribeJobsCommand: {
        jobs: [{ status: "SUCCEEDED", container: { logStreamName: "stream" } }],
      },
    });
    let token = 0;
    mocks.logsSend.mockReset().mockImplementation(() =>
      // Past the cap the mock fails, so a missing cap shows as one call too many.
      ++token > 200
        ? Promise.reject(new Error("read past the page cap"))
        : Promise.resolve({ events: [], nextForwardToken: `t${token}` }),
    );
    const backend = createAwsBatchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, scripts, running);

    expect(await backend.readLogs(state)).toEqual({});
    expect(mocks.logsSend).toHaveBeenCalledTimes(200);
  });

  /** Settles only when its abort signal aborts, as a stalled request does. */
  const stalled = (
    _command: unknown,
    options?: { abortSignal?: AbortSignal },
  ) => {
    stallSignals.push(options?.abortSignal);
    return new Promise((_resolve, reject) => {
      options?.abortSignal?.addEventListener("abort", () =>
        reject(new Error("aborted")),
      );
    });
  };
  const stallSignals: (AbortSignal | undefined)[] = [];

  /** Never settles, as a call stalled before it reaches the network does. */
  const hung = () => new Promise(() => undefined);

  /** A launched Batch job whose status read saw it stop at `stoppedAt`, then whose `stalls` call answers with `stall`. */
  const stalledBatchJob = async (
    stalls: string,
    stoppedAt: number,
    stall: typeof stalled = stalled,
  ) => {
    stubBatch({
      DescribeJobsCommand: {
        jobs: [
          {
            status: "SUCCEEDED",
            stoppedAt,
            container: { logStreamName: "stream" },
          },
        ],
      },
    });
    mocks.logsSend
      .mockReset()
      .mockImplementation(stalls === "GetLogEventsCommand" ? stall : stalled);
    mocks.awsClientConfigs.length = 0;
    const backend = createAwsBatchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, scripts, running);
    expect(await backend.checkStatus(state)).toBe("succeeded");
    stallSignals.length = 0;
    if (stalls === "DescribeJobsCommand") {
      const answer = mocks.batchSend.getMockImplementation() as
        | ((command: unknown) => Promise<unknown>)
        | undefined;
      mocks.batchSend.mockImplementation(
        (
          command: { constructor: { name: string } },
          options?: { abortSignal?: AbortSignal },
        ) =>
          command.constructor.name === stalls
            ? stall(command, options)
            : answer?.(command),
      );
    }
    return { backend, state };
  };

  /** Whether `promise` settles within `ms` of faked time, and only then. */
  const settlesAfter = async (promise: Promise<unknown>, ms: number) => {
    let settled = false;
    const mark = () => {
      settled = true;
    };
    void promise.then(mark, mark);
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    return promise;
  };

  it.each([
    ["a log page stalls", "GetLogEventsCommand", stalled, [true]],
    ["the job's description stalls", "DescribeJobsCommand", stalled, [true]],
    ["a call ignores its abort signal", "GetLogEventsCommand", hung, []],
  ])(
    "ends a Batch log read where %s at its deadline, keeping the stop time a status read saw",
    async (_, stalls, stall, aborted) => {
      const stoppedAt = Date.UTC(2026, 0, 1, 12);
      const { backend, state } = await stalledBatchJob(
        stalls,
        stoppedAt,
        stall,
      );

      vi.useFakeTimers();
      try {
        expect(
          await settlesAfter(backend.readLogs(state), LOG_READ_DEADLINE_MS),
        ).toEqual({ finishedAt: new Date(stoppedAt) });
      } finally {
        vi.useRealTimers();
      }
      // The stalled call was handed the deadline's signal, which aborted.
      expect(stallSignals.map((signal) => signal?.aborted)).toEqual(aborted);
      // Writes get no request timeout: one retried after it was sent could
      // submit a job twice.
      expect(mocks.awsClientConfigs).toEqual([
        { requestHandler: { connectionTimeout: 10_000 } },
        { requestHandler: { connectionTimeout: 10_000 } },
      ]);
    },
  );

  it("goes no further with a Batch log read cut off at its deadline when its page comes late", async () => {
    const late = Promise.withResolvers<unknown>();
    const { backend, state } = await stalledBatchJob(
      "GetLogEventsCommand",
      Date.UTC(2026, 0, 1, 12),
      () => {
        // The first page comes at once; the second ignores the signal.
        const call = mocks.logsSend.mock.calls.length;
        return call === 1
          ? Promise.resolve({
              events: [{ message: "a" }],
              nextForwardToken: "t1",
            })
          : call === 2
            ? late.promise
            : Promise.resolve({ events: [], nextForwardToken: `t${call}` });
      },
    );

    vi.useFakeTimers();
    try {
      await settlesAfter(backend.readLogs(state), LOG_READ_DEADLINE_MS);
    } finally {
      vi.useRealTimers();
    }
    late.resolve({ events: [{ message: "b" }], nextForwardToken: "t2" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.logsSend).toHaveBeenCalledTimes(2);
  });

  it("leaves a Batch job running when its status read times out in the SDK", async () => {
    const { backend, state } = await stalledBatchJob(
      "DescribeJobsCommand",
      Date.now(),
      () =>
        Promise.reject(
          Object.assign(new Error("connection timed out"), {
            name: "TimeoutError",
          }),
        ),
    );

    expect(await backend.checkStatus(state)).toBe("running");
  });

  it("leaves a Batch job running when its status read stalls past the deadline", async () => {
    const { backend, state } = await stalledBatchJob(
      "DescribeJobsCommand",
      Date.now(),
    );

    vi.useFakeTimers();
    try {
      expect(
        await settlesAfter(backend.checkStatus(state), REQUEST_DEADLINE_MS),
      ).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a Kubernetes job's finish time from its reader container's end", async () => {
    const finishedAt = new Date(Date.UTC(2026, 0, 1, 12));
    mocks.listNamespacedPod.mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPod.mockResolvedValue({
      status: {
        containerStatuses: [
          {
            name: "compiler",
            state: { terminated: { finishedAt: new Date(0) } },
          },
          { name: "reader", state: { terminated: { finishedAt } } },
        ],
      },
    });
    mocks.readNamespacedPodLog.mockReset().mockResolvedValue("");
    const backend = createK8sBackend();
    await backend.init();

    expect((await backend.readLogs(jobState())).finishedAt).toEqual(finishedAt);
  });

  it.each([
    [
      "its pod lookup comes",
      "listNamespacedPod",
      () => Promise.resolve({ items: [{ metadata: { name: "compile-pod" } }] }),
      [mocks.readNamespacedPod, mocks.readNamespacedPodLog],
    ],
    [
      "its pod's status fails",
      "readNamespacedPod",
      () => Promise.reject(new Error("socket hang up")),
      [mocks.readNamespacedPodLog],
    ],
    [
      "a container log fails",
      "readNamespacedPodLog",
      () => Promise.reject(new Error("socket hang up")),
      [],
    ],
  ] as const)(
    "ends a Kubernetes log read where %s late at its deadline, starting and logging nothing after it",
    async (_, late, settle, notStarted) => {
      const lateCall = Promise.withResolvers<unknown>();
      mocks.listNamespacedPod.mockReset().mockResolvedValue({
        items: [{ metadata: { name: "compile-pod" } }],
      });
      mocks.readNamespacedPodLog.mockReset().mockResolvedValue("");
      mocks.readNamespacedPod.mockReset().mockResolvedValue({ status: {} });
      mocks[late].mockImplementationOnce(() => lateCall.promise);
      mocks.logger.warn.mockClear();
      const backend = createK8sBackend();
      await backend.init();

      vi.useFakeTimers();
      try {
        expect(
          await settlesAfter(
            backend.readLogs(jobState()),
            LOG_READ_DEADLINE_MS,
          ),
        ).toEqual({});
      } finally {
        vi.useRealTimers();
      }
      lateCall.resolve(settle());
      await new Promise((resolve) => setImmediate(resolve));

      for (const call of notStarted) {
        expect(call).not.toHaveBeenCalled();
      }
      // One pod lookup per read, and one warning: the deadline's.
      expect(mocks.listNamespacedPod).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      "its pod's status",
      () => {
        mocks.readNamespacedPod
          .mockReset()
          .mockRejectedValue(new Error("socket hang up"));
      },
      { compileLog: "compiled", readerLog: "read" },
      "pod diagnostics",
    ],
    [
      "its compiler log",
      () => {
        mocks.readNamespacedPodLog.mockImplementation(
          ({ container }: { container: string }) =>
            container === "compiler"
              ? Promise.reject(new Error("socket hang up"))
              : Promise.resolve("read"),
        );
      },
      { readerLog: "read", diagnostics: "OOMKilled", outOfMemory: true },
      "compiler logs",
    ],
  ] as const)(
    "keeps the rest of a Kubernetes log read when %s fails before its deadline, with a warning",
    async (_, fail, kept, warning) => {
      mocks.listNamespacedPod.mockReset().mockResolvedValue({
        items: [{ metadata: { name: "compile-pod" } }],
      });
      mocks.readNamespacedPod.mockReset().mockResolvedValue({
        status: {
          containerStatuses: [
            {
              name: "compiler",
              state: { terminated: { reason: "OOMKilled" } },
            },
          ],
        },
      });
      mocks.readNamespacedPodLog
        .mockReset()
        .mockImplementation(({ container }: { container: string }) =>
          Promise.resolve(container === "compiler" ? "compiled" : "read"),
        );
      fail();
      mocks.logger.warn.mockClear();
      const backend = createK8sBackend();
      await backend.init();

      expect(await backend.readLogs(jobState())).toEqual(kept);
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(warning),
      );
    },
  );

  it("flags only a Kubernetes reader log over the limit, asking for a little more", async () => {
    mocks.listNamespacedPod.mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPod.mockResolvedValue({ status: {} });
    const over = `${MiB.repeat(MAX_JOB_LOG_BYTES / MiB.length)}x`;
    const readWithOver = async (overContainer: string) => {
      mocks.readNamespacedPodLog
        .mockReset()
        .mockImplementation(({ container }: { container: string }) =>
          Promise.resolve(container === overContainer ? over : ""),
        );
      const backend = createK8sBackend();
      await backend.init();
      return backend.readLogs(jobState());
    };

    expect((await readWithOver("compiler")).overLimit).toBeUndefined();
    expect((await readWithOver("reader")).overLimit).toBe(true);
    expect(mocks.readNamespacedPodLog).toHaveBeenCalledWith(
      expect.objectContaining({ limitBytes: MAX_JOB_LOG_BYTES + 64 * 1024 }),
    );
  });
});

describe("restart recovery", () => {
  const since = new Date(Date.UTC(2026, 0, 1, 12));
  const before = since.getTime() - 1;

  it("recovers the Batch jobs still active and those that finished since, on this network", async () => {
    type Summary = { jobId: string; stoppedAt?: number; createdAt?: number };
    const listed: Record<string, Summary[]> = {
      // "succeeded-since" finished between the two listings.
      RUNNING: [
        { jobId: "running" },
        { jobId: "finishing" },
        { jobId: "succeeded-since" },
      ],
      SUCCEEDED: [
        { jobId: "succeeded-since", stoppedAt: since.getTime() },
        { jobId: "succeeded-before", stoppedAt: before },
      ],
      FAILED: [
        { jobId: "failed-since", stoppedAt: since.getTime() + 1 },
        { jobId: "failed-before", stoppedAt: before },
        // Failed before it ran: no stop time.
        { jobId: "failed-unstarted", createdAt: since.getTime() + 2 },
      ],
    };
    // "finishing" finished after it was listed, before it was described.
    const readerNonce = nonce();
    const details: Record<string, Record<string, unknown>> = {
      running: {
        status: "RUNNING",
        // The shape DescribeJobs returned for finished jobs: the override
        // variables, the job definition declaring none.
        container: {
          environment: [
            { name: "NARGO_HOME", value: "/root/nargo" },
            { name: "GIT_URL", value: githubUrl },
            { name: "AZTEC_VERSION", value: "v6.0.0" },
            { name: "GIT_COMMIT", value: commitHash },
            { name: "SUB_PATH", value: subPath },
            { name: "READER_NONCE", value: readerNonce },
          ],
        },
      },
      finishing: { status: "SUCCEEDED", stoppedAt: since.getTime() + 3 },
      "succeeded-since": { status: "SUCCEEDED", stoppedAt: since.getTime() },
      "failed-since": { status: "FAILED", stoppedAt: since.getTime() + 1 },
      "failed-unstarted": { status: "FAILED", createdAt: since.getTime() + 2 },
    };
    const described: string[] = [];
    mocks.batchSend
      .mockReset()
      .mockImplementation(
        (command: {
          constructor: { name: string };
          input: { jobStatus?: string; jobs?: string[] };
        }) => {
          if (command.constructor.name === "ListJobsCommand") {
            return Promise.resolve({
              jobSummaryList: (listed[command.input.jobStatus ?? ""] ?? []).map(
                (summary) => ({
                  ...summary,
                  jobName: `compile-${summary.jobId}`,
                }),
              ),
            });
          }
          described.push(...(command.input.jobs ?? []));
          return Promise.resolve({
            jobs: (command.input.jobs ?? []).map((id) => ({
              jobId: id,
              jobName: `compile-${id}`,
              tags: { "chicmoz-job-id": id, "chicmoz-l2-network": "sandbox" },
              ...details[id],
            })),
          });
        },
      );
    const backend = createAwsBatchBackend();
    await backend.init();

    const recovered = await backend.recoverActiveJobs(since);

    expect(described.length).toBe(new Set(described).size);
    expect(
      Object.fromEntries(
        recovered.map(({ jobId, finished }) => [
          jobId,
          finished && [finished.status, finished.at.getTime()],
        ]),
      ),
    ).toEqual({
      running: undefined,
      finishing: ["succeeded", since.getTime() + 3],
      "succeeded-since": ["succeeded", since.getTime()],
      "failed-since": ["failed", since.getTime() + 1],
      "failed-unstarted": ["failed", since.getTime() + 2],
    });
    // Only "running" was launched with these variables; the others predate them.
    expect(
      Object.fromEntries(
        recovered.map((job) => [
          job.jobId,
          [job.commitHash, job.subPath, job.readerNonce],
        ]),
      ),
    ).toEqual({
      running: [commitHash, subPath, readerNonce],
      finishing: [undefined, undefined, undefined],
      "succeeded-since": [undefined, undefined, undefined],
      "failed-since": [undefined, undefined, undefined],
      "failed-unstarted": [undefined, undefined, undefined],
    });
    expect(pathsContaining(loggedCalls(), readerNonce)).toEqual([]);
  });

  it("recovers the Batch jobs other listings found when one status cannot be listed", async () => {
    mocks.batchSend
      .mockReset()
      .mockImplementation(
        (command: {
          constructor: { name: string };
          input: { jobStatus?: string; jobs?: string[] };
        }) => {
          if (command.constructor.name === "ListJobsCommand") {
            return command.input.jobStatus === "SUCCEEDED"
              ? Promise.reject(new Error("listing failed"))
              : Promise.resolve({
                  jobSummaryList:
                    command.input.jobStatus === "RUNNING"
                      ? [{ jobId: "running", jobName: "compile-running" }]
                      : [],
                });
          }
          return Promise.resolve({
            jobs: (command.input.jobs ?? []).map((id) => ({
              jobId: id,
              jobName: `compile-${id}`,
              status: "RUNNING",
              tags: { "chicmoz-job-id": id, "chicmoz-l2-network": "sandbox" },
            })),
          });
        },
      );
    const backend = createAwsBatchBackend();
    await backend.init();

    const recovered = await backend.recoverActiveJobs(since);

    expect(recovered.map(({ jobId }) => jobId)).toEqual(["running"]);
  });

  it("leaves no deadline behind when a Batch read throws at once", async () => {
    mocks.batchSend.mockReset().mockImplementation(() => {
      throw new Error("middleware failed");
    });
    const backend = createAwsBatchBackend();
    await backend.init();

    vi.useFakeTimers();
    try {
      expect(await backend.recoverActiveJobs(since)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers the Kubernetes jobs still active and those that finished since", async () => {
    const readerNonce = nonce();
    type Env = { name: string; value: string }[];
    const job = (
      name: string,
      type?: string,
      finishedAt?: number,
      env?: { compiler: Env; reader: Env },
    ) => ({
      metadata: { name, labels: { "chicmoz-job-id": name } },
      spec: {
        template: {
          spec: {
            initContainers: env
              ? [{ name: "compiler", env: env.compiler }]
              : [],
            containers: env ? [{ name: "reader", env: env.reader }] : [],
          },
        },
      },
      status: {
        conditions:
          finishedAt === undefined
            ? []
            : [
                {
                  type,
                  status: "True",
                  lastTransitionTime: new Date(finishedAt),
                },
              ],
      },
    });
    mocks.listNamespacedJob.mockResolvedValue({
      items: [
        job("running", undefined, undefined, {
          compiler: [
            { name: "GIT_URL", value: githubUrl },
            { name: "GIT_COMMIT", value: commitHash },
            { name: "SUB_PATH", value: subPath },
          ],
          reader: [{ name: "READER_NONCE", value: readerNonce }],
        }),
        job("complete-since", "Complete", since.getTime()),
        job("failed-since", "Failed", since.getTime() + 1),
        job("complete-before", "Complete", before),
      ],
    });
    const backend = createK8sBackend();
    await backend.init();

    const recovered = await backend.recoverActiveJobs(since);

    expect(
      Object.fromEntries(
        recovered.map(({ jobId, finished }) => [
          jobId,
          finished && [finished.status, finished.at.getTime()],
        ]),
      ),
    ).toEqual({
      running: undefined,
      "complete-since": ["succeeded", since.getTime()],
      "failed-since": ["failed", since.getTime() + 1],
    });
    expect(
      Object.fromEntries(
        recovered.map((job) => [
          job.jobId,
          [job.commitHash, job.subPath, job.readerNonce],
        ]),
      ),
    ).toEqual({
      running: [commitHash, subPath, readerNonce],
      "complete-since": [undefined, undefined, undefined],
      "failed-since": [undefined, undefined, undefined],
    });
    expect(pathsContaining(loggedCalls(), readerNonce)).toEqual([]);
  });
});

// The services' pinned Node base image: it has /bin/sh and node, which a
// Batch job's command needs to unpack its script, as the compiler image does.
const STAND_IN_BASE_IMAGE =
  "node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea";

const docker = (
  args: string[],
  { input, timeout = 120_000 }: { input?: string; timeout?: number } = {},
) =>
  spawnSync("docker", args, {
    encoding: "utf8",
    input,
    timeout,
    // A job's output carries its whole artifact, several MB.
    maxBuffer: 256 * 1024 * 1024,
  });

const dockerAvailable =
  spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status ===
  0;

// GitHub's runners have Docker, so there a missing daemon fails rather than skips.
describe.skipIf(!dockerAvailable && process.env.GITHUB_ACTIONS !== "true")(
  "AWS Batch job in an image with the compiler image's entrypoint",
  () => {
    const image = `chicmoz-batch-entrypoint-test:${randomUUID()}`;
    const containers: string[] = [];

    beforeAll(() => {
      // Docker applies only the last ENTRYPOINT.
      const entrypoint = readFileSync(
        new URL(
          "../../../event-cannon/Dockerfile.compile-contracts",
          import.meta.url,
        ),
        "utf8",
      )
        .match(/^ENTRYPOINT\s.*$/gim)
        ?.at(-1);
      expect(entrypoint).toBeDefined();
      const build = docker(["build", "--quiet", "--tag", image, "-"], {
        input: `FROM ${STAND_IN_BASE_IMAGE}\n${entrypoint}\n`,
      });
      expect(build.status, build.stderr).toBe(0);
    }, 180_000);

    afterAll(() => {
      if (containers.length > 0) {
        docker(["rm", "--force", "--volumes", ...containers]);
      }
      docker(["image", "rm", "--force", image]);
    });

    /**
     * Runs `command` as the container's CMD, which is what Batch does with a
     * job's `command`; with `withOptions`, `command` starts with `docker run`
     * options and the image.
     */
    const runAsBatchJob = (command: string[] = [], withOptions = false) => {
      const name = `chicmoz-batch-entrypoint-test-${randomUUID()}`;
      containers.push(name);
      const { status, stdout, stderr } = docker([
        "run",
        "--rm",
        "--name",
        name,
        "--network",
        "none",
        ...(withOptions ? command : [image, ...command]),
      ]);
      return { status, stdout, stderr };
    };

    it("runs the job's script and returns its output and exit code", async () => {
      stubBatch();
      const backend = createAwsBatchBackend();
      await backend.init();
      // A fresh image, so this launch registers its own job definition.
      const state = {
        ...jobState(),
        compilerImage: `contract-compiler:${randomUUID()}`,
      };

      await backend.launch(
        state,
        {
          compileScript: "echo compile-ran",
          readerScript: "echo reader-ran && exit 7",
        },
        running,
      );

      const [definition] = sentInputs<RegisterJobDefinitionCommandInput>(
        "RegisterJobDefinitionCommand",
      ).filter(
        (input) => input.containerProperties?.image === state.compilerImage,
      );
      const [submit] = sentInputs<SubmitJobCommandInput>(
        "SubmitJobCommand",
      ).filter((input) => input.jobName === state.backendJobName);
      expect({
        job: runAsBatchJob(submit?.containerOverrides?.command),
        placeholder: runAsBatchJob(definition?.containerProperties?.command),
      }).toMatchObject({
        job: { status: 7, stdout: "compile-ran\nreader-ran\n" },
        placeholder: { status: 0, stdout: "chicmoz-compiler-placeholder\n" },
      });
    }, 60_000);

    it("gives the reader its nonce and keeps it out of the compile step's environment", async () => {
      stubBatch();
      const backend = createAwsBatchBackend();
      await backend.init();
      const state = { ...jobState(), readerNonce: nonce() };

      await backend.launch(
        state,
        {
          compileScript: "env",
          readerScript: 'echo "reader:$READER_NONCE"; env',
        },
        running,
      );

      const [submit] = sentInputs<SubmitJobCommandInput>(
        "SubmitJobCommand",
      ).filter((input) => input.jobName === state.backendJobName);
      const job = runAsBatchJob(
        [
          ...(submit?.containerOverrides?.environment ?? []).flatMap(
            ({ name = "", value = "" }) => ["--env", `${name}=${value}`],
          ),
          image,
          ...(submit?.containerOverrides?.command ?? []),
        ],
        true,
      );
      expect(job.status, job.stderr).toBe(0);
      const [compileEnvironment, readerOutput = ""] =
        job.stdout.split("reader:");
      expect(compileEnvironment).toContain(`GIT_URL=${githubUrl}`);
      expect(compileEnvironment).not.toContain(state.readerNonce);
      // The reader's shell expands it; the reader's own commands do not inherit it.
      const [readerLine, ...readerEnvironment] = readerOutput.split("\n");
      expect(readerLine).toBe(state.readerNonce);
      expect(readerEnvironment.join("\n")).toContain(`GIT_URL=${githubUrl}`);
      expect(readerEnvironment.join("\n")).not.toContain(state.readerNonce);
    }, 60_000);
  },
);

// The default k8s reader image, and the stand-in for the compiler image the
// Batch reader runs in.
const READER_IMAGES = [
  "alpine:3.19@sha256:6baf43584bcb78f2e5847d1de515f23499913ac9f12bdf834811a3145eb11ca1",
  STAND_IN_BASE_IMAGE,
];

describe.skipIf(!dockerAvailable && process.env.GITHUB_ACTIONS !== "true")(
  "reader script in the images it runs in",
  () => {
    const output = mkdtempSync(join(tmpdir(), "reader-output-"));
    const linkedOutput = mkdtempSync(join(tmpdir(), "reader-output-"));
    const artifactFile = fileURLToPath(
      new URL(
        "../../../event-cannon/src/contract-projects/ExplorerShowcase/target/explorer_showcase-ExplorerShowcase.json",
        import.meta.url,
      ),
    );

    beforeAll(() => {
      mkdirSync(join(output, "artifact"));
      writeFileSync(
        join(output, "artifact", "artifact.json"),
        readFileSync(artifactFile),
      );
      mkdirSync(join(linkedOutput, "elsewhere"));
      writeFileSync(join(linkedOutput, "elsewhere", "artifact.json"), "{}");
      symlinkSync("elsewhere", join(linkedOutput, "artifact"));
    });

    afterAll(() => {
      rmSync(output, { recursive: true, force: true });
      rmSync(linkedOutput, { recursive: true, force: true });
    });

    // Read-only, as the k8s reader mounts the job's output.
    const readerNonce = nonce();
    const runReader = (image: string, outputDir: string) =>
      docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--env",
        `READER_NONCE=${readerNonce}`,
        "--volume",
        `${outputDir}:/output:ro`,
        "--entrypoint",
        "/bin/sh",
        image,
        "-c",
        buildReaderScript(),
      ]);

    // Only the images' own gzip, base64 and sha256sum show how they print it.
    it.each(READER_IMAGES)(
      "prints ExplorerShowcase in short lines in %s, read back byte for byte",
      (image) => {
        const run = runReader(image, output);

        expect(run.status, run.stderr).toBe(0);
        // No line a log path would split, whatever the file's own lines.
        expect(
          Math.max(...run.stdout.split("\n").map((line) => line.length)),
        ).toBeLessThanOrEqual(OUTPUT_LINE_LENGTH);
        expect(parseArtifactLog(run.stdout, readerNonce)).toEqual(
          readFileSync(artifactFile),
        );
      },
      120_000,
    );

    it.each(READER_IMAGES)(
      "refuses an artifact under a linked /output/artifact in %s",
      (image) => {
        const run = runReader(image, linkedOutput);

        expect(run.status).toBe(1);
        expect(run.stdout).toBe("NO_ARTIFACT_FOUND\n");
      },
      120_000,
    );
  },
);

// An image built from Dockerfile.compile-contracts for the Aztec version
// ExplorerShowcase pins, e.g. contract-compiler:6.0.0 from
// scripts/build_contract_compiler.sh. Building one pulls a 2 GB Aztec image,
// so unset, the block is skipped.
const compilerImage = process.env.CONTRACT_COMPILER_IMAGE ?? "";

type Artifact = { functions: { name: string; verification_key?: string }[] };

const verificationKeys = ({ functions }: Artifact) =>
  Object.fromEntries(
    functions.flatMap(({ name, verification_key: key }) =>
      key ? [[name, key]] : [],
    ),
  );

describe.skipIf(!compilerImage)(
  "AWS Batch compile job in the compiler image, with no network",
  () => {
    const contract = fileURLToPath(
      new URL(
        "../../../event-cannon/src/contract-projects/ExplorerShowcase",
        import.meta.url,
      ),
    );
    const committedArtifact = "target/explorer_showcase-ExplorerShowcase.json";
    // The job clones this volume's repository instead of GitHub.
    const source = `chicmoz-compile-source-${randomUUID()}`;
    const containers: string[] = [];

    afterAll(() => {
      if (containers.length > 0) {
        docker(["rm", "--force", ...containers]);
      }
      docker(["volume", "rm", "--force", source]);
    });

    const runOffline = (args: string[], timeout?: number) => {
      const name = `chicmoz-compile-test-${randomUUID()}`;
      containers.push(name);
      return docker(
        ["run", "--rm", "--name", name, "--network", "none", ...args],
        { timeout },
      );
    };

    it("compiles a contract and derives its private functions' verification keys", async () => {
      // The fixture commits its target/, as many sources do; the job must still
      // compile. The mark shows the returned artifact is not the committed file.
      const seeded = runOffline([
        "--volume",
        `${contract}:/contract:ro`,
        "--volume",
        `${source}:/source`,
        compilerImage,
        `cp -R /contract/. /source && cd /source && jq '. + {chicmozSeeded: true}' ${committedArtifact} > /tmp/seeded.json && mv /tmp/seeded.json ${committedArtifact} && git init -q && git add -A && git -c user.name=test -c user.email=test@localhost commit -qm source && git rev-parse HEAD`,
      ]);
      expect(seeded.status, seeded.stderr).toBe(0);
      const seededCommit = seeded.stdout.trim().split("\n").at(-1);

      stubBatch();
      const backend = createAwsBatchBackend();
      await backend.init();
      const state: JobState = {
        ...jobState(),
        githubUrl: "/source",
        gitRef: undefined,
        subPath: undefined,
        commitHash: seededCommit,
        compilerImage,
        readerNonce: nonce(),
      };
      await backend.launch(
        state,
        {
          compileScript: buildCompileScript(state.subPath),
          readerScript: buildReaderScript(),
        },
        running,
      );
      const [submit] = sentInputs<SubmitJobCommandInput>(
        "SubmitJobCommand",
      ).filter((input) => input.jobName === state.backendJobName);

      const job = runOffline(
        [
          "--volume",
          `${source}:/source:ro`,
          ...(submit?.containerOverrides?.environment ?? []).flatMap(
            ({ name = "", value = "" }) => ["--env", `${name}=${value}`],
          ),
          compilerImage,
          ...(submit?.containerOverrides?.command ?? []),
        ],
        600_000,
      );
      expect(
        job.status,
        `${job.stdout.slice(-4000)}\n${job.stderr.slice(-4000)}`,
      ).toBe(0);

      // Keys derived from the wrong CRS points would differ from the committed ones.
      const compiled = JSON.parse(
        parseArtifactLog(job.stdout, state.readerNonce ?? "").toString("utf8"),
      ) as Artifact & { chicmozSeeded?: boolean };
      expect(compiled.chicmozSeeded).toBeUndefined();
      const committed = readFileSync(
        `${contract}/${committedArtifact}`,
        "utf8",
      );
      expect(verificationKeys(compiled)).toEqual(
        verificationKeys(JSON.parse(committed) as Artifact),
      );
    }, 660_000);
  },
);
