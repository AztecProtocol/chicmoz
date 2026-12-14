import {
  type RegisterJobDefinitionCommandInput,
  type SubmitJobCommandInput,
} from "@aws-sdk/client-batch";
import { spawn, spawnSync } from "node:child_process";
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
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JOB_TIMEOUT_SECONDS } from "../../src/environment.js";
import {
  type JobState,
  MAX_JOB_LOG_BYTES,
  MAX_JOB_OUTPUT_BYTES,
} from "../../src/svcs/job-manager/backend.js";
import {
  BATCH_JOB_ATTEMPTS,
  BATCH_OVERRIDES_LIMIT,
  buildUploadStep,
  createAwsBatchBackend,
} from "../../src/svcs/job-manager/backends/aws-batch.js";
import {
  LOG_READ_DEADLINE_MS,
  REQUEST_DEADLINE_MS,
} from "../../src/svcs/job-manager/backends/deadline.js";
import {
  OUTPUT_LINE_LENGTH,
  buildReaderScript,
  parseArtifactLog,
} from "../../src/svcs/job-manager/backends/k8s-output.js";
import { createK8sBackend } from "../../src/svcs/job-manager/backends/k8s.js";
import { MAX_SUB_PATH_LENGTH } from "../../src/svcs/job-manager/inputs.js";
import {
  JobOutputMissing,
  JobOutputTooLarge,
  RESULT_UPLOAD_EXIT_CODE,
} from "../../src/svcs/job-manager/job-output.js";
import { jobName } from "../../src/svcs/job-manager/naming.js";
import {
  buildCompileScript,
  buildOutputCleanup,
} from "../../src/svcs/job-manager/scripts.js";
import { readerBlock } from "./reader-output.js";

const mocks = vi.hoisted(() => {
  // environment.ts parses these at import; the aws-batch backend refuses to start without them.
  process.env.AWS_BATCH_JOB_QUEUE = "compile-queue";
  process.env.AWS_BATCH_EXECUTION_ROLE_ARN =
    "arn:aws:iam::000000000000:role/compile";
  process.env.AWS_BATCH_OUTPUT_BUCKET = "compile-output-test-bucket";
  return {
    // The API server answers a create with the Job it created.
    createNamespacedJob: vi.fn(({ body }: { body: unknown }) =>
      Promise.resolve(body),
    ),
    listNamespacedJob: vi.fn(),
    listNamespacedPod: vi.fn(),
    readNamespacedJob: vi.fn(),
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
        readNamespacedJob: mocks.readNamespacedJob,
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
    CancelJobCommand: class CancelJobCommand extends Command {},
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
  GetLogEventsCommand: class {
    constructor(readonly input: { logStreamName?: string }) {}
  },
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

const compileScript = "compile-script";

const BUCKET = process.env.AWS_BATCH_OUTPUT_BUCKET ?? "";

type S3Request = {
  method: string;
  hostname: string;
  path: string;
  query: Record<string, string>;
};
type S3Answer = {
  statusCode: number;
  headers?: Record<string, string>;
  body?: Readable;
};

/** What the next S3 request is answered with. */
const s3Answer = vi.fn<(request: S3Request) => S3Answer | Promise<S3Answer>>();
/** Every S3 request sent so far. */
const s3Requests: S3Request[] = [];

/** An S3 error response, its message naming the bucket's host as S3's can. */
const s3Error = (statusCode: number): S3Answer => ({
  statusCode,
  headers: { "content-type": "application/xml" },
  body: Readable.from([
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><Error><Code>Status${statusCode}</Code><Message>Refused at ${BUCKET}.s3.amazonaws.com</Message></Error>`,
    ),
  ]),
});

// A request handler is the SDK's transport, so the signer and the
// deserializer run as in production, with no network.
const s3Handler = {
  handle: async (request: S3Request) => {
    s3Requests.push(request);
    const { statusCode, headers = {}, body } = await s3Answer(request);
    return {
      response: { statusCode, headers, body: body ?? Readable.from([]) },
    };
  },
  updateHttpClientConfig: () => undefined,
  httpHandlerConfigs: () => ({}),
};

/** S3 clients that sign with fake credentials expiring at `expiration`, and send to the stub. */
const s3ClientConfig = ({
  expiration = new Date(Date.now() + 6 * 3600_000),
  sessionToken,
}: { expiration?: Date; sessionToken?: string } = {}) => ({
  region: "us-east-1",
  credentials: {
    accessKeyId: "test-access-key-id",
    secretAccessKey: "test-secret-access-key",
    sessionToken,
    expiration,
  },
  requestHandler: s3Handler,
});

const batchBackend = (options?: Parameters<typeof s3ClientConfig>[0]) =>
  createAwsBatchBackend({ s3ClientConfig: s3ClientConfig(options) });

/** The result upload URL a Batch job was submitted with. */
const uploadUrlOf = (input: SubmitJobCommandInput | undefined): URL =>
  new URL(
    input?.containerOverrides?.environment?.find(
      ({ name }) => name === "RESULT_UPLOAD_URL",
    )?.value ?? "",
  );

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

/** Whether `promise` settles within `ms` of faked time, and only then. */
const settlesAfter = async <T>(promise: Promise<T>, ms: number) => {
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

    await backend.launch(state, compileScript, running);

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
                args: [compileScript],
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
              { command: ["/bin/sh", "-c"], args: [buildReaderScript()] },
            ],
          },
        },
      },
    });
  });

  it("keeps a finished Kubernetes job for longer than its result is read again and recovered", async () => {
    const { RECOVERY_LOOKBACK_MS } = await import(
      "../../src/svcs/job-manager/index.js"
    );
    const backend = createK8sBackend();
    await backend.init();

    await backend.launch(
      { ...jobState(), readerNonce: nonce() },
      compileScript,
      running,
    );

    const [{ body: job }] = mocks.createNamespacedJob.mock.calls[0] as [
      { body: { spec: { ttlSecondsAfterFinished: number } } },
    ];
    expect(job.spec.ttlSecondsAfterFinished * 1000).toBeGreaterThan(
      RECOVERY_LOOKBACK_MS,
    );
  });

  it("passes the repository inputs to an AWS Batch job only as environment values and tags, and the upload URL it signs only as an environment value", async () => {
    stubBatch();
    const backend = batchBackend();
    await backend.init();
    const state = jobState();

    await backend.launch(state, compileScript, running);

    const submits = sentInputs<SubmitJobCommandInput>("SubmitJobCommand");
    expect(submits).toHaveLength(1);
    const [input] = submits;
    expect(unpackedScript(input.containerOverrides?.command?.[0])).toBe(
      `set -e\nresult_upload_url="$RESULT_UPLOAD_URL"\nunset RESULT_UPLOAD_URL\nmkdir -p /output /workspace\n${compileScript} || exit 1\n${buildUploadStep()}`,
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
          { name: "RESULT_UPLOAD_URL" },
        ],
      },
    });
    // A PUT of the job's one key, for as long as the job can wait and run.
    const url = uploadUrlOf(input);
    expect(url.hostname).toBe(`${BUCKET}.s3.us-east-1.amazonaws.com`);
    expect(url.pathname).toBe(
      `/sandbox/${state.backendJobName}/${commitHash}.json`,
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe(
      String(BATCH_JOB_ATTEMPTS * JOB_TIMEOUT_SECONDS + 3600),
    );
    expect(
      [...url.searchParams.keys()].filter((key) => /checksum/i.test(key)),
    ).toEqual([]);
    expect(pathsContaining(input, url.href)).toEqual([
      "containerOverrides.environment.5.value",
    ]);
    const signed = (mocks.logger.info.mock.calls as unknown[][])
      .flat()
      .find((line) =>
        String(line).startsWith(
          `Signed the result upload of jobId=${state.jobId}: `,
        ),
      );
    expect(signed).toMatch(
      new RegExp(
        `: key=sandbox/${state.backendJobName}/${commitHash}\\.json urlLength=${url.href.length} credRemainingSec=21(599|600) effectiveExpirySec=${BATCH_JOB_ATTEMPTS * JOB_TIMEOUT_SECONDS + 3600}$`,
      ),
    );
    for (const secret of [
      url.searchParams.get("X-Amz-Signature") ?? "",
      BUCKET,
      "READER_NONCE",
    ]) {
      expect(pathsContaining(loggedCalls(), secret)).toEqual([]);
    }
    expect(pathsContaining(input, "READER_NONCE")).toEqual([]);
    expect(pathsContaining(input, githubUrl).sort()).toEqual([
      "containerOverrides.environment.1.value",
      "tags.chicmoz-github-url",
    ]);
    expect(pathsContaining(input, commitHash)).toEqual([
      "containerOverrides.environment.3.value",
      "containerOverrides.environment.5.value",
    ]);
    expect(pathsContaining(input, gitRef)).toEqual([]);
    expect(pathsContaining(input, subPath)).toEqual([
      "containerOverrides.environment.4.value",
    ]);
  });

  it("submits every AWS Batch job with a retry strategy that retries a platform stop alone, over a definition registered with one attempt", async () => {
    const compilerImage = `contract-compiler:${randomUUID()}`;
    stubBatch({
      DescribeJobDefinitionsCommand: {
        jobDefinitions: [
          {
            jobDefinitionArn: "arn:registered-definition",
            revision: 1,
            retryStrategy: { attempts: 1 },
            containerProperties: { image: compilerImage },
          },
        ],
      },
    });
    const backend = batchBackend();
    await backend.init();
    const state = { ...jobState(), compilerImage };

    await backend.launch(state, compileScript, running);

    expect(
      sentInputs<RegisterJobDefinitionCommandInput>(
        "RegisterJobDefinitionCommand",
      ).filter((input) => input.containerProperties?.image === compilerImage),
    ).toEqual([]);
    const [input] = sentInputs<SubmitJobCommandInput>(
      "SubmitJobCommand",
    ).filter((sent) => sent.jobName === state.backendJobName);
    expect(input).toMatchObject({
      jobDefinition: "arn:registered-definition",
      retryStrategy: { attempts: 2 },
    });
    const entries = input.retryStrategy?.evaluateOnExit ?? [];
    // Batch refuses a job whose entries break its API model's limits.
    expect(entries.length).toBeLessThanOrEqual(5);
    for (const { onStatusReason, onReason, onExitCode } of entries) {
      for (const pattern of [onStatusReason ?? "", onReason ?? ""]) {
        expect(pattern).toMatch(/^(?=.{0,512}$)[A-Za-z0-9.: \t]*\*?$/);
      }
      expect(onExitCode ?? "").toMatch(/^(?=.{0,512}$)[0-9]*\*?$/);
    }

    // Batch's documented matching: an entry applies when each condition it
    // names matches, a trailing `*` matching a prefix; the first such entry
    // decides, and none means a retry. Whether `*` matches a field the attempt
    // lacks is not documented, so both readings are checked.
    const actionFor = (
      attempt: { statusReason?: string; reason?: string; exitCode?: number },
      starMatchesAbsent: boolean,
    ) => {
      const matches = (pattern?: string, value?: string) =>
        pattern === undefined ||
        (value === undefined
          ? starMatchesAbsent && pattern === "*"
          : pattern.endsWith("*")
            ? value.startsWith(pattern.slice(0, -1))
            : value === pattern);
      return (
        entries.find(
          (entry) =>
            matches(entry.onStatusReason, attempt.statusReason) &&
            matches(entry.onReason, attempt.reason) &&
            matches(entry.onExitCode, attempt.exitCode?.toString()),
        )?.action ?? "RETRY"
      );
    };
    const reclaimed = "Your Spot Task was interrupted.";
    const exited = "Essential container in task exited";
    const attempts = {
      reclaimedRunning: { statusReason: reclaimed, exitCode: 137 },
      reclaimedBeforeStart: { statusReason: reclaimed },
      retired: { statusReason: "TERMINATION", exitCode: 137 },
      compileFailedAsReclaimed: { statusReason: reclaimed, exitCode: 1 },
      uploadFailedAsReclaimed: {
        statusReason: reclaimed,
        exitCode: RESULT_UPLOAD_EXIT_CODE,
      },
      compileFailed: { statusReason: exited, exitCode: 1 },
      uploadFailed: { statusReason: exited, exitCode: RESULT_UPLOAD_EXIT_CODE },
      killedForMemory: {
        statusReason: exited,
        reason: "OutOfMemoryError: Container killed due to memory usage",
        exitCode: 137,
      },
      imageMissing: {
        statusReason: "Task failed to start",
        reason: "CannotPullContainerError: pull access denied",
      },
      // The image cannot unpack the script, so no compile ran.
      imageUnusable: { statusReason: exited, exitCode: 127 },
    };
    const actions = (starMatchesAbsent: boolean) =>
      Object.fromEntries(
        Object.entries(attempts).map(([name, attempt]) => [
          name,
          actionFor(attempt, starMatchesAbsent),
        ]),
      );
    const expected = {
      reclaimedRunning: "RETRY",
      reclaimedBeforeStart: "RETRY",
      retired: "RETRY",
      compileFailedAsReclaimed: "EXIT",
      uploadFailedAsReclaimed: "EXIT",
      compileFailed: "EXIT",
      uploadFailed: "EXIT",
      killedForMemory: "EXIT",
      imageMissing: "EXIT",
      imageUnusable: "EXIT",
    };
    expect(actions(true)).toEqual(expected);
    // Read strictly, any attempt with no container reason, no platform stop
    // and no exit code of the script's own retries too, as an unusable image does.
    expect(actions(false)).toEqual({ ...expected, imageUnusable: "RETRY" });
  });

  it("warns when the credentials a Batch launch signs with expire before the job could finish", async () => {
    stubBatch();
    const backend = batchBackend({
      expiration: new Date(Date.now() + 10 * 60_000),
    });
    await backend.init();
    const state = jobState();
    mocks.logger.warn.mockClear();

    await backend.launch(state, compileScript, running);

    expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    const [[warning]] = mocks.logger.warn.mock.calls as [[string]];
    expect(warning).toMatch(
      new RegExp(
        `^Signed the result upload of jobId=${state.jobId}: .* credRemainingSec=(\\d+) effectiveExpirySec=\\1; it may expire before the job uploads$`,
      ),
    );
  });

  // STS's session tokens vary in length; 2,048 base64 characters, with `+`,
  // `/` and `=` to URL-encode, is the length the launch logs must stay under.
  const SESSION_TOKEN = `${"A".repeat(1984)}${"+/".repeat(31)}==`;

  it("keeps an AWS Batch job's container overrides within Batch's limit for the longest accepted inputs and a long session token", async () => {
    stubBatch();
    const backend = batchBackend({ sessionToken: SESSION_TOKEN });
    await backend.init();
    // The URL must clone, so GitHub's longest owner and repository names (and
    // its wiki form) bound it; the version is `v` and Docker's longest tag.
    const state = {
      ...jobState(),
      githubUrl: `https://github.com/${"o".repeat(39)}/${"r".repeat(100)}.wiki.git/`,
      aztecVersion: `v${"0".repeat(128)}`,
      subPath: "s/".repeat(MAX_SUB_PATH_LENGTH / 2),
    };

    await backend.launch(state, buildCompileScript(state.subPath), running);

    const [input] = sentInputs<SubmitJobCommandInput>(
      "SubmitJobCommand",
    ).filter((sent) => sent.jobName === state.backendJobName);
    expect(uploadUrlOf(input).searchParams.get("X-Amz-Security-Token")).toBe(
      SESSION_TOKEN,
    );
    // 1 KiB is left for what Batch adds: the container's name and its own variables.
    expect(
      JSON.stringify(input?.containerOverrides).length,
    ).toBeLessThanOrEqual(BATCH_OVERRIDES_LIMIT - 1024);
  });

  it("names no bucket when signing a launch's upload fails", async () => {
    vi.resetModules();
    // A name S3 refuses, which the SDK's refusal quotes.
    vi.stubEnv("AWS_BATCH_OUTPUT_BUCKET", `${BUCKET}/misplaced`);
    try {
      const { createAwsBatchBackend: createWithBucket } = await import(
        "../../src/svcs/job-manager/backends/aws-batch.js"
      );
      stubBatch();
      const backend = createWithBucket({ s3ClientConfig: s3ClientConfig() });
      await backend.init();
      const state = jobState();

      const error: unknown = await backend
        .launch(state, compileScript, running)
        .catch((e: unknown) => e);

      expect((error as Error).message).toContain("[redacted]");
      expect((error as Error).message).not.toContain(BUCKET);
      expect(
        sentInputs<SubmitJobCommandInput>("SubmitJobCommand").filter(
          (input) => input.jobName === state.backendJobName,
        ),
      ).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names neither the upload URL nor the bucket when Batch refuses a job", async () => {
    stubBatch();
    const answer = mocks.batchSend.getMockImplementation()!;
    mocks.batchSend.mockImplementation(
      (command: {
        constructor: { name: string };
        input: SubmitJobCommandInput;
      }) => {
        if (command.constructor.name !== "SubmitJobCommand") {
          return answer(command) as unknown;
        }
        const overrides = JSON.stringify(command.input.containerOverrides);
        // The overrides whole, then the URL's query alone, as signed and decoded.
        const { search } = uploadUrlOf(command.input);
        // As the SDK raises Batch's refusal.
        return Promise.reject(
          Object.assign(
            new Error(
              `Refused ${overrides}; at ${search}; ${decodeURIComponent(search)}`,
            ),
            {
              name: "ClientException",
              $fault: "client",
              $metadata: { httpStatusCode: 400 },
            },
          ),
        );
      },
    );
    const backend = batchBackend({ sessionToken: SESSION_TOKEN });
    await backend.init();

    const error: unknown = await backend
      .launch(jobState(), compileScript, running)
      .catch((e: unknown) => e);

    const { message } = error as Error;
    expect(message).toContain(
      '{"name":"RESULT_UPLOAD_URL","value":"[redacted]"}',
    );
    for (const secret of [
      BUCKET,
      SESSION_TOKEN,
      encodeURIComponent(SESSION_TOKEN),
      "test-access-key-id",
    ]) {
      expect(message).not.toContain(secret);
    }
    expect(message).not.toMatch(/X-Amz-Signature=[0-9a-f]/);
  });

  it("submits no AWS Batch job whose container overrides would pass the limit", async () => {
    stubBatch();
    const backend = batchBackend({ sessionToken: SESSION_TOKEN.repeat(3) });
    await backend.init();
    const state = jobState();

    await expect(backend.launch(state, compileScript, running)).rejects.toThrow(
      `The container overrides of jobId=${state.jobId} are `,
    );
    expect(
      sentInputs<SubmitJobCommandInput>("SubmitJobCommand").filter(
        (input) => input.jobName === state.backendJobName,
      ),
    ).toEqual([]);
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
      backend.launch(state, compileScript, membership.signal),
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
    const backend = batchBackend();
    await backend.init();
    // A fresh image, so the launch looks its job definition up.
    const state = {
      ...jobState(),
      compilerImage: `contract-compiler:${randomUUID()}`,
    };
    const membership = new AbortController();
    const lost = new Error("member lost its partition");

    // Aborted while its job definition is looked up.
    const launching = backend.launch(state, compileScript, membership.signal);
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
        compileScript,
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
    const backend = batchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, compileScript, running);

    expect(await backend.readLogs(state)).toMatchObject({ outOfMemory: true });
  });
});

describe("AWS Batch logs", () => {
  const failedJob = async (
    container: object = { logStreamName: "stream", exitCode: 75 },
  ) => {
    stubBatch({
      DescribeJobsCommand: { jobs: [{ status: "FAILED", container }] },
    });
    const backend = batchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, compileScript, running);
    return { backend, state };
  };

  it("reads a failed job's whole log stream as its compile log, with its exit code", async () => {
    const messages = [
      "===STAGE:COMPILE===",
      "Done.",
      "===STAGE:RESULT_UPLOAD===",
      "Result upload failed: HTTP 403 (curl exit 0)",
    ];
    // A page ends the read when it returns the token it was given.
    mocks.logsSend
      .mockReset()
      .mockResolvedValueOnce({
        events: messages.slice(0, 3).map((message) => ({ message })),
        nextForwardToken: "a",
      })
      .mockResolvedValueOnce({
        events: messages.slice(3).map((message) => ({ message })),
        nextForwardToken: "b",
      })
      .mockResolvedValueOnce({ events: [], nextForwardToken: "b" });
    const { backend, state } = await failedJob();

    expect(await backend.readLogs(state)).toEqual({
      compileLog: messages.join("\n"),
      diagnostics: "exitCode=75",
      outOfMemory: false,
      exitCode: 75,
      platformStopped: false,
    });
    expect(mocks.logger.info).toHaveBeenCalledWith(
      `Read ${messages.length} log events in 3 pages for jobId=${state.jobId}`,
    );
  });

  it("keeps a failed job's exit code and memory kill when its log cannot be read", async () => {
    mocks.logsSend.mockReset().mockRejectedValue(new Error("throttled"));
    const { backend, state } = await failedJob({
      logStreamName: "stream",
      exitCode: 137,
      reason: "OutOfMemoryError: Container killed due to memory usage",
    });

    expect(await backend.readLogs(state)).toEqual({
      exitCode: 137,
      outOfMemory: true,
      platformStopped: false,
    });
  });
});

describe("platform stop", () => {
  const reclaimed = "Your Spot Task was interrupted.";
  const exited = "Essential container in task exited";

  /** A launched Batch job that Batch describes as each of `descriptions` in turn, then as the last. */
  const describedJob = async (...descriptions: Record<string, unknown>[]) => {
    stubBatch();
    const answer = mocks.batchSend.getMockImplementation()!;
    let described = 0;
    mocks.batchSend.mockImplementation(
      (command: { constructor: { name: string } }) =>
        command.constructor.name === "DescribeJobsCommand"
          ? Promise.resolve({
              jobs: [
                descriptions[Math.min(described++, descriptions.length - 1)],
              ],
            })
          : (answer(command) as unknown),
    );
    mocks.logsSend.mockReset().mockResolvedValue({ events: [] });
    const backend = batchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, compileScript, running);
    return { backend, state };
  };

  const readStreams = () =>
    mocks.logsSend.mock.calls.map(
      ([command]) =>
        (command as { input: { logStreamName?: string } }).input.logStreamName,
    );

  it.each<{
    ended: string;
    job: { statusReason: string; exitCode?: number; reason?: string };
    platformStopped: boolean;
  }>([
    {
      ended: "reclaimed while it ran",
      job: { statusReason: reclaimed, exitCode: 137 },
      platformStopped: true,
    },
    {
      ended: "reclaimed before it started",
      job: { statusReason: reclaimed },
      platformStopped: true,
    },
    {
      ended: "retired while it ran",
      job: { statusReason: "TERMINATION", exitCode: 137 },
      platformStopped: true,
    },
    {
      ended: "failed by its own script as it was reclaimed",
      job: { statusReason: reclaimed, exitCode: 1 },
      platformStopped: false,
    },
    {
      ended: "killed for memory as it was reclaimed",
      job: {
        statusReason: reclaimed,
        exitCode: 137,
        reason: "OutOfMemoryError: Container killed due to memory usage",
      },
      platformStopped: false,
    },
    {
      ended: "failed by its own script",
      job: { statusReason: exited, exitCode: 1 },
      platformStopped: false,
    },
  ])(
    "reads a Batch job $ended as stopped by the platform: $platformStopped",
    async ({ job: { statusReason, exitCode, reason }, platformStopped }) => {
      const { backend, state } = await describedJob({
        status: "FAILED",
        statusReason,
        container: {
          exitCode,
          reason,
          logStreamName: exitCode === undefined ? undefined : "stream",
        },
      });

      expect(await backend.readLogs(state)).toMatchObject({
        exitCode,
        platformStopped,
      });
      // A platform stop's log is not published, so not read.
      expect(readStreams()).toEqual(
        exitCode !== undefined && !platformStopped ? ["stream"] : [],
      );
    },
  );

  // Overlapping polls can see an earlier description land after a later one.
  it.each<[string, { status: string; container?: { exitCode: number } }]>([
    ["an earlier description of it running", { status: "RUNNING" }],
    [
      "a description of it finished that omits its status reason",
      { status: "FAILED", container: { exitCode: 137 } },
    ],
  ])(
    "keeps a reclaimed Batch job stopped by the platform when its log read's description is %s",
    async (_, later) => {
      const { backend, state } = await describedJob(
        {
          status: "FAILED",
          statusReason: reclaimed,
          container: { logStreamName: "stream", exitCode: 137 },
        },
        {
          ...later,
          container: { logStreamName: "stream", ...later.container },
        },
      );
      expect(await backend.checkStatus(state)).toBe("failed");

      expect(await backend.readLogs(state)).toMatchObject({
        exitCode: 137,
        platformStopped: true,
      });
    },
  );

  // Batch can leave a retried job's own container fields on an earlier attempt.
  const firstAttempt = {
    statusReason: reclaimed,
    container: { logStreamName: "first-attempt", exitCode: 137 },
  };
  it.each([
    {
      ended: "failed by its own script",
      lastAttempt: {
        statusReason: exited,
        container: { logStreamName: "second-attempt", exitCode: 1 },
      },
      expected: {
        streams: ["second-attempt"],
        exitCode: 1,
        platformStopped: false,
      },
    },
    {
      ended: "reclaimed before it started",
      lastAttempt: { statusReason: reclaimed },
      expected: { streams: [], exitCode: undefined, platformStopped: true },
    },
  ])(
    "reads a retried Batch job whose last attempt $ended by that attempt alone",
    async ({ lastAttempt, expected }) => {
      const { backend, state } = await describedJob(
        { status: "RUNNING", container: firstAttempt.container },
        {
          status: "FAILED",
          statusReason: lastAttempt.statusReason,
          container: firstAttempt.container,
          attempts: [firstAttempt, lastAttempt],
        },
      );
      expect(await backend.checkStatus(state)).toBe("running");
      expect(await backend.checkStatus(state)).toBe("failed");

      const logs = await backend.readLogs(state);

      expect({
        streams: readStreams(),
        exitCode: logs.exitCode,
        platformStopped: logs.platformStopped,
      }).toEqual(expected);
    },
  );

  it("reads a retried Batch job's timeout from its last attempt's status reason when the job's own is missing", async () => {
    const { backend, state } = await describedJob({
      status: "FAILED",
      container: firstAttempt.container,
      attempts: [
        firstAttempt,
        {
          statusReason: "Job attempt duration exceeded timeout",
          container: { logStreamName: "second-attempt", exitCode: 137 },
        },
      ],
    });

    expect(await backend.getFailureReason(state)).toBe("timeout");
  });

  it("reads a Kubernetes pod's disruption from its listing when the pod read fails", async () => {
    mocks.listNamespacedPod.mockResolvedValue({
      items: [
        {
          metadata: { name: "compile-pod" },
          status: {
            conditions: [{ type: "DisruptionTarget", status: "True" }],
          },
        },
      ],
    });
    mocks.readNamespacedPod.mockRejectedValue(new Error("socket hang up"));
    mocks.readNamespacedPodLog.mockResolvedValue("===STAGE:COMPILE===");
    const backend = createK8sBackend();
    await backend.init();

    expect(await backend.readLogs(jobState())).toMatchObject({
      compileLog: "===STAGE:COMPILE===",
      platformStopped: true,
    });
  });

  it("reads a Kubernetes job as stopped by the platform when its pod has a disruption condition", async () => {
    mocks.listNamespacedPod.mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPodLog.mockResolvedValue("===STAGE:COMPILE===");
    const backend = createK8sBackend();
    await backend.init();

    const platformStopped = [];
    for (const conditions of [
      [
        {
          type: "DisruptionTarget",
          status: "True",
          reason: "PreemptionByScheduler",
        },
      ],
      [{ type: "Ready", status: "False" }],
    ]) {
      mocks.readNamespacedPod.mockResolvedValue({ status: { conditions } });
      platformStopped.push(
        (await backend.readLogs(jobState())).platformStopped,
      );
    }

    expect(platformStopped).toEqual([true, false]);
  });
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
    const backend = batchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, compileScript, running);

    const { compileLog } = await backend.readLogs(state);
    expect(compileLog?.length).toBeLessThanOrEqual(MAX_JOB_LOG_BYTES);
    expect(mocks.logger.info).toHaveBeenCalledWith(
      `Read ${pages - 2} log events in ${pages - 1} pages for jobId=${state.jobId}, stopping at ${MAX_JOB_LOG_BYTES} bytes`,
    );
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
    const backend = batchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, compileScript, running);

    expect(await backend.readLogs(state)).toEqual({
      outOfMemory: false,
      platformStopped: false,
    });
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

  /** A launched Batch job whose status read saw it exit 75, then whose `stalls` call answers with `stall`. */
  const stalledBatchJob = async (
    stalls: string,
    stall: typeof stalled = stalled,
  ) => {
    stubBatch({
      DescribeJobsCommand: {
        jobs: [
          {
            status: "FAILED",
            container: { logStreamName: "stream", exitCode: 75 },
          },
        ],
      },
    });
    mocks.logsSend
      .mockReset()
      .mockImplementation(stalls === "GetLogEventsCommand" ? stall : stalled);
    mocks.awsClientConfigs.length = 0;
    const backend = batchBackend();
    await backend.init();
    const state = jobState();
    await backend.launch(state, compileScript, running);
    expect(await backend.checkStatus(state)).toBe("failed");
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

  it.each([
    ["a log page stalls", "GetLogEventsCommand", stalled, [true]],
    ["the job's description stalls", "DescribeJobsCommand", stalled, [true]],
    ["a call ignores its abort signal", "GetLogEventsCommand", hung, []],
  ])(
    "ends a Batch log read where %s at its deadline, keeping the exit code a status read saw",
    async (_, stalls, stall, aborted) => {
      const { backend, state } = await stalledBatchJob(stalls, stall);

      vi.useFakeTimers();
      try {
        expect(
          await settlesAfter(backend.readLogs(state), LOG_READ_DEADLINE_MS),
        ).toEqual({
          exitCode: 75,
          outOfMemory: false,
          platformStopped: false,
        });
      } finally {
        vi.useRealTimers();
      }
      // The stalled call was handed the deadline's signal, which aborted.
      expect(stallSignals.map((signal) => signal?.aborted)).toEqual(aborted);
      // Each handler bounds only the connection: a request's deadline is its
      // own. Cancellations and SubmitJob are sent once per call.
      expect(mocks.awsClientConfigs).toEqual([
        { requestHandler: { connectionTimeout: 10_000 } },
        { requestHandler: { connectionTimeout: 10_000 } },
        { requestHandler: { connectionTimeout: 10_000 }, maxAttempts: 1 },
        { requestHandler: { connectionTimeout: 10_000 }, maxAttempts: 1 },
        { requestHandler: { connectionTimeout: 10_000 } },
      ]);
    },
  );

  it("goes no further with a Batch log read cut off at its deadline when its page comes late", async () => {
    const late = Promise.withResolvers<unknown>();
    const { backend, state } = await stalledBatchJob(
      "GetLogEventsCommand",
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

  /** An error as the Batch client throws it once its own retries are spent. */
  const sdkError = (name: string, httpStatusCode?: number) =>
    Object.assign(new Error(`synthetic ${name}`), {
      name,
      $metadata: { httpStatusCode },
    });

  it.each([
    ["times out in the SDK", () => Promise.reject(sdkError("TimeoutError"))],
    [
      "is still throttled after the SDK's retries",
      () => Promise.reject(sdkError("ThrottlingException", 400)),
    ],
    ["answers without the job", () => Promise.resolve({ jobs: [] })],
  ])(
    "reads a Batch job's status as unknown when its read %s",
    async (_, answer) => {
      const { backend, state } = await stalledBatchJob(
        "DescribeJobsCommand",
        answer,
      );

      expect(await backend.checkStatus(state)).toBe("unknown");
    },
  );

  it("reads a Batch job's status as unknown when its read stalls past the deadline", async () => {
    const { backend, state } = await stalledBatchJob("DescribeJobsCommand");

    vi.useFakeTimers();
    try {
      expect(
        await settlesAfter(backend.checkStatus(state), REQUEST_DEADLINE_MS),
      ).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["stalls", stalled, [true]],
    ["ignores its abort signal", hung, []],
  ])(
    "reads a Batch job waiting past its threshold as running, within the deadline, when its cancellation %s",
    async (_, stall, aborted) => {
      stallSignals.length = 0;
      stubBatch({
        DescribeJobsCommand: {
          jobs: [{ status: "RUNNABLE", createdAt: Date.now() - 1800_000 }],
        },
      });
      const answer = mocks.batchSend.getMockImplementation() as
        | ((command: unknown) => Promise<unknown>)
        | undefined;
      mocks.batchSend.mockImplementation(
        (
          command: { constructor: { name: string } },
          options?: { abortSignal?: AbortSignal },
        ) =>
          command.constructor.name === "CancelJobCommand"
            ? stall(command, options)
            : answer?.(command),
      );
      // A module of its own: a failed cancellation pauses the next ones.
      vi.resetModules();
      const fresh = await import(
        "../../src/svcs/job-manager/backends/aws-batch.js"
      );
      const backend = fresh.createAwsBatchBackend({
        s3ClientConfig: s3ClientConfig(),
      });
      await backend.init();
      const state = jobState();
      await backend.launch(state, compileScript, running);
      const warned = () =>
        mocks.logger.warn.mock.calls.filter(([line]) =>
          String(line).includes("batch:CancelJob"),
        ).length;
      const before = warned();

      vi.useFakeTimers();
      try {
        expect(
          await settlesAfter(backend.checkStatus(state), REQUEST_DEADLINE_MS),
        ).toBe("running");
      } finally {
        vi.useRealTimers();
      }
      expect(warned() - before).toBe(1);
      expect(stallSignals.map((signal) => signal?.aborted)).toEqual(aborted);
    },
  );

  /** An error as the Kubernetes client throws it for an answer outside 2xx. */
  const apiError = (code: number, body: string) =>
    Object.assign(new Error(`HTTP-Code: ${code}`), { code, body });
  /** The API server's answer that the Job `name` of `group` does not exist. */
  const notFound = (name: string, group = "batch") =>
    apiError(
      404,
      JSON.stringify({
        kind: "Status",
        apiVersion: "v1",
        status: "Failure",
        reason: "NotFound",
        details: { name, group, kind: "jobs" },
        code: 404,
      }),
    );

  it.each([
    [
      "finds the Job complete",
      ({ name }: { name: string }) =>
        Promise.resolve({
          metadata: { name },
          status: { conditions: [{ type: "Complete", status: "True" }] },
        }),
      "succeeded",
    ],
    ["fails", () => Promise.reject(new Error("socket hang up")), "unknown"],
    ["answers with a null body", () => Promise.resolve(null), "unknown"],
    ["answers with an empty Job", () => Promise.resolve({}), "unknown"],
    [
      "answers with another Job",
      () => Promise.resolve({ metadata: { name: "compile-other" } }),
      "unknown",
    ],
    [
      "answers 404 from something in front of the API server",
      () => Promise.reject(apiError(404, "<html>Not Found</html>")),
      "unknown",
    ],
    [
      "answers that another Job does not exist",
      () => Promise.reject(notFound("compile-other")),
      "unknown",
    ],
    [
      "answers that a Job of another group does not exist",
      ({ name }: { name: string }) => Promise.reject(notFound(name, "other")),
      "unknown",
    ],
    [
      "answers that the Job does not exist",
      ({ name }: { name: string }) => Promise.reject(notFound(name)),
      "gone",
    ],
  ])(
    "reads a Kubernetes job's status when its read %s",
    async (_, answer, status) => {
      mocks.readNamespacedJob.mockReset().mockImplementation(answer);
      const backend = createK8sBackend();
      await backend.init();

      expect(await backend.checkStatus(jobState())).toBe(status);
    },
  );

  it("reads a Kubernetes job's status as unknown when its read stalls past the deadline", async () => {
    mocks.readNamespacedJob
      .mockReset()
      .mockReturnValue(new Promise(() => undefined));
    const backend = createK8sBackend();
    await backend.init();

    vi.useFakeTimers();
    try {
      expect(
        await settlesAfter(
          backend.checkStatus(jobState()),
          REQUEST_DEADLINE_MS,
        ),
      ).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  const never = () => new Promise(() => undefined);
  it.each([
    [
      "no call answers",
      never,
      2 * REQUEST_DEADLINE_MS,
      "unable to read job status",
    ],
    // A stalled pod listing must not lose the Job's own reason.
    [
      "only the Job read answers",
      ({ name }: { name: string }) =>
        Promise.resolve({
          metadata: { name },
          status: {
            conditions: [
              { type: "Failed", status: "True", reason: "DeadlineExceeded" },
            ],
          },
        }),
      REQUEST_DEADLINE_MS,
      "timeout",
    ],
  ])(
    "settles a Kubernetes failure-reason read where %s, each call at its deadline, and logs the cut-off listing",
    async (_, readJob, settlesAt, reason) => {
      mocks.listNamespacedPod.mockReset().mockImplementation(never);
      mocks.readNamespacedPod.mockReset().mockImplementation(never);
      mocks.readNamespacedJob.mockReset().mockImplementation(readJob);
      mocks.logger.warn.mockClear();
      const backend = createK8sBackend();
      await backend.init();
      const state = jobState();

      vi.useFakeTimers();
      try {
        expect(
          await settlesAfter(backend.getFailureReason(state), settlesAt),
        ).toBe(reason);
      } finally {
        vi.useRealTimers();
      }
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Kubernetes pod listing for jobId=${state.jobId} took over ${REQUEST_DEADLINE_MS} ms`,
        ),
      );
    },
  );

  it.each([
    // The listing's catch must still fall back to the Job.
    [
      "the pod listing",
      () => Promise.reject(undefined),
      ({ name }: { name: string }) =>
        Promise.resolve({
          metadata: { name },
          status: {
            conditions: [
              { type: "Failed", status: "True", reason: "DeadlineExceeded" },
            ],
          },
        }),
      "timeout",
    ],
    // The Job read's catch must still answer.
    [
      "the Job read",
      () =>
        Promise.resolve({
          items: [{ metadata: { name: "compile-pod" }, status: {} }],
        }),
      () => Promise.reject(null),
      "unable to read job status",
    ],
  ])(
    "reads a failed Kubernetes job's reason, never rejecting, when %s rejects with no error value",
    async (_, listPods, readJob, reason) => {
      mocks.listNamespacedPod.mockReset().mockImplementation(listPods);
      mocks.readNamespacedJob.mockReset().mockImplementation(readJob);
      const backend = createK8sBackend();
      await backend.init();

      await expect(backend.getFailureReason(jobState())).resolves.toBe(reason);
    },
  );

  // A second read of the pod, which could stall, is not needed for its reason.
  it("reads a failed Kubernetes job's waiting reason from its pod listing alone", async () => {
    mocks.listNamespacedPod.mockReset().mockResolvedValue({
      items: [
        {
          metadata: { name: "compile-pod" },
          status: {
            initContainerStatuses: [
              {
                name: "compiler",
                state: {
                  waiting: { reason: "ErrImagePull", message: "not found" },
                },
              },
            ],
          },
        },
      ],
    });
    mocks.readNamespacedPod.mockReset().mockImplementation(never);
    mocks.readNamespacedJob.mockReset().mockImplementation(never);
    const backend = createK8sBackend();
    await backend.init();

    expect(await backend.getFailureReason(jobState())).toBe(
      "ErrImagePull: not found",
    );
    expect(mocks.readNamespacedPod).not.toHaveBeenCalled();
    expect(mocks.readNamespacedJob).not.toHaveBeenCalled();
  });

  it("reads a Batch job it holds no handle for as gone", async () => {
    const backend = batchBackend();
    await backend.init();

    expect(await backend.checkStatus(jobState())).toBe("gone");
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
      {
        readerLog: "read",
        diagnostics: "OOMKilled",
        outOfMemory: true,
        platformStopped: false,
      },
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

  it("refuses a Kubernetes reader log over the limit as too large, asking for a little more", async () => {
    mocks.listNamespacedPod.mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPodLog
      .mockReset()
      .mockResolvedValue(`${MiB.repeat(MAX_JOB_LOG_BYTES / MiB.length)}x`);
    const backend = createK8sBackend();
    await backend.init();

    await expect(
      backend.fetchArtifact({ ...jobState(), readerNonce: nonce() }, running),
    ).rejects.toBeInstanceOf(JobOutputTooLarge);
    expect(mocks.readNamespacedPodLog).toHaveBeenCalledTimes(1);
    expect(mocks.readNamespacedPodLog).toHaveBeenCalledWith(
      expect.objectContaining({
        container: "reader",
        limitBytes: MAX_JOB_LOG_BYTES + 64 * 1024,
      }),
    );
  });
});

describe("Kubernetes artifact read", () => {
  it("stops a read at once when its caller's signal aborts, and starts none once aborted", async () => {
    const state = { ...jobState(), readerNonce: nonce() };
    mocks.listNamespacedPod.mockReset().mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPodLog
      .mockReset()
      .mockImplementation(() => new Promise(() => undefined));
    const backend = createK8sBackend();
    await backend.init();
    const drainEnd = new AbortController();
    const drained = new Error("drain ended");

    const reading = backend.fetchArtifact(state, drainEnd.signal);
    await vi.waitFor(() =>
      expect(mocks.readNamespacedPodLog).toHaveBeenCalledTimes(1),
    );
    drainEnd.abort(drained);

    await expect(reading).rejects.toBe(drained);
    mocks.listNamespacedPod.mockClear();
    await expect(backend.fetchArtifact(state, drainEnd.signal)).rejects.toBe(
      drained,
    );
    expect(mocks.listNamespacedPod).not.toHaveBeenCalled();
  });

  it("reads a job's artifact from its reader log in one read, and refuses a job with no nonce unread", async () => {
    const state = { ...jobState(), readerNonce: nonce() };
    const artifact = Buffer.from('{"artifact":"own"}');
    mocks.listNamespacedPod.mockReset().mockResolvedValue({
      items: [{ metadata: { name: "compile-pod" } }],
    });
    mocks.readNamespacedPodLog
      .mockReset()
      .mockResolvedValue(
        ["Done.", ...readerBlock(artifact, state.readerNonce)].join("\n"),
      );
    const backend = createK8sBackend();
    await backend.init();

    expect(await backend.fetchArtifact(state, running)).toEqual(artifact);
    await expect(
      backend.fetchArtifact({ ...state, readerNonce: undefined }, running),
    ).rejects.toBeInstanceOf(JobOutputMissing);
    expect(mocks.readNamespacedPodLog).toHaveBeenCalledTimes(1);
    expect(mocks.readNamespacedPodLog).toHaveBeenCalledWith(
      expect.objectContaining({ name: "compile-pod", container: "reader" }),
    );
  });

  // Missing is final; any other failure is read again later.
  const listed = (items: object[]) => () => Promise.resolve({ items });
  const pod = [{ metadata: { name: "compile-pod" } }];
  it.each([
    ["the job's pod is gone", listed([]), () => Promise.resolve(""), true],
    [
      "its reader log holds no artifact",
      listed(pod),
      () => Promise.resolve("Done."),
      true,
    ],
    [
      "the pod listing fails",
      () => Promise.reject(new Error("connect ECONNREFUSED")),
      () => Promise.resolve(""),
      false,
    ],
    [
      "the reader-log call fails",
      listed(pod),
      () => Promise.reject(new Error("socket hang up")),
      false,
    ],
  ])(
    "reads a Kubernetes artifact as missing only when it is: %s",
    async (_, listPods, readLog, missing) => {
      const state = { ...jobState(), readerNonce: nonce() };
      mocks.listNamespacedPod.mockReset().mockImplementation(listPods);
      mocks.readNamespacedPodLog.mockReset().mockImplementation(readLog);
      const backend = createK8sBackend();
      await backend.init();

      const error: unknown = await backend
        .fetchArtifact(state, running)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error instanceof JobOutputMissing).toBe(missing);
    },
  );
});

describe("AWS Batch artifact read", () => {
  /** A body of `chunks`, counting the bytes it hands out. */
  const countedBody = (chunks: Buffer[]) => {
    const counted = { handedOut: 0, body: undefined as unknown as Readable };
    let next = 0;
    counted.body = new Readable({
      // Hands out one chunk per read, so a read stops where its reader does.
      highWaterMark: 0,
      read() {
        const chunk = chunks[next++];
        counted.handedOut += chunk?.length ?? 0;
        this.push(chunk ?? null);
      },
    });
    return counted;
  };

  const readArtifact = async (state = jobState()) => {
    const backend = batchBackend();
    await backend.init();
    return backend.fetchArtifact(state, running);
  };

  it("reads a job's artifact from the one object its URL could write", async () => {
    const artifact = Buffer.from('{"artifact":"own"}');
    s3Requests.length = 0;
    s3Answer.mockReset().mockResolvedValue({
      statusCode: 200,
      headers: { "content-length": String(artifact.length) },
      body: Readable.from([artifact.subarray(0, 5), artifact.subarray(5)]),
    });
    const state = jobState();

    expect(await readArtifact(state)).toEqual(artifact);
    expect(s3Requests).toMatchObject([
      {
        method: "GET",
        hostname: `${BUCKET}.s3.us-east-1.amazonaws.com`,
        path: `/sandbox/${state.backendJobName}/${commitHash}.json`,
      },
    ]);
  });

  it.each([
    ["a missing object", () => s3Error(404), true],
    [
      "an object it may not read, as S3 answers a missing one",
      () => s3Error(403),
      true,
    ],
    ["any other refusal", () => s3Error(400), false],
    [
      "a body that fails midway",
      () => ({
        statusCode: 200,
        headers: { "content-length": "4" },
        body: new Readable({
          read() {
            this.destroy(new Error(`socket closed by ${BUCKET}.s3`));
          },
        }),
      }),
      false,
    ],
  ])("fails on %s, naming no bucket", async (_, answer, missing) => {
    s3Answer.mockReset().mockImplementation(answer);

    const error: unknown = await readArtifact().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error instanceof JobOutputMissing).toBe(missing);
    expect((error as Error).message).not.toContain(BUCKET);
  });

  it.each([
    ["no stated length", {}],
    ["a negative stated length", { "content-length": "-1" }],
  ])(
    "refuses an object with %s without reading its body",
    async (_, headers) => {
      const counted = countedBody([Buffer.from("{}")]);
      s3Answer.mockReset().mockResolvedValue({
        statusCode: 200,
        headers,
        body: counted.body,
      });

      await expect(readArtifact()).rejects.toThrow("has no stated length");
      expect(counted.body.destroyed).toBe(true);
      expect(counted.handedOut).toBe(0);
    },
  );

  it("refuses an object whose stated length passes the bound without reading its body", async () => {
    const counted = countedBody([Buffer.alloc(1024)]);
    s3Answer.mockReset().mockResolvedValue({
      statusCode: 200,
      headers: { "content-length": String(MAX_JOB_OUTPUT_BYTES + 1) },
      body: counted.body,
    });

    await expect(readArtifact()).rejects.toBeInstanceOf(JobOutputTooLarge);
    expect(counted.body.destroyed).toBe(true);
    expect(counted.handedOut).toBe(0);
  });

  it.each([
    ["longer", [10, 10, 10], 20],
    ["shorter", [8], 8],
  ])(
    "refuses a body %s than its stated length, reading no chunk past the first beyond it",
    async (_, chunkLengths, handedOut) => {
      const stated = 16;
      const counted = countedBody(
        chunkLengths.map((chunkLength) => Buffer.alloc(chunkLength)),
      );
      s3Answer.mockReset().mockResolvedValue({
        statusCode: 200,
        headers: { "content-length": String(stated) },
        body: counted.body,
      });

      await expect(readArtifact()).rejects.toThrow(
        /^The artifact object (holds more than|ended at \d+ of) its 16 bytes/,
      );
      expect(counted.body.destroyed).toBe(true);
      expect(counted.handedOut).toBe(handedOut);
    },
  );

  it("fails a read at once when its caller's signal aborts, and destroys the body that comes after", async () => {
    const late = Promise.withResolvers<void>();
    const counted = countedBody([Buffer.from("{}")]);
    s3Answer.mockReset().mockImplementation(async () => {
      await late.promise;
      return {
        statusCode: 200,
        headers: { "content-length": "2" },
        body: counted.body,
      };
    });
    const backend = batchBackend();
    await backend.init();
    const drainEnd = new AbortController();
    const drained = new Error("drain ended");
    s3Requests.length = 0;

    const reading = backend.fetchArtifact(jobState(), drainEnd.signal);
    await vi.waitFor(() => expect(s3Requests).toHaveLength(1));
    drainEnd.abort(drained);

    await expect(reading).rejects.toBe(drained);
    // Once aborted, a read sends nothing.
    await expect(
      backend.fetchArtifact(jobState(), drainEnd.signal),
    ).rejects.toBe(drained);
    expect(s3Requests).toHaveLength(1);
    late.resolve();
    await vi.waitFor(() => expect(counted.body.destroyed).toBe(true));
    expect(counted.handedOut).toBe(0);
  });

  it("fails a read whose object comes after its deadline, and destroys the late body", async () => {
    const late = Promise.withResolvers<void>();
    const counted = countedBody([Buffer.from("{}")]);
    s3Answer.mockReset().mockImplementation(async () => {
      await late.promise;
      return {
        statusCode: 200,
        headers: { "content-length": "2" },
        body: counted.body,
      };
    });
    const backend = batchBackend();
    await backend.init();

    vi.useFakeTimers();
    try {
      await expect(
        settlesAfter(
          backend.fetchArtifact(jobState(), running),
          REQUEST_DEADLINE_MS,
        ),
      ).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
    late.resolve();

    await vi.waitFor(() => expect(counted.body.destroyed).toBe(true));
    expect(counted.handedOut).toBe(0);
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
    const uploadUrl = `https://${BUCKET}.s3.amazonaws.com/upload?X-Amz-Signature=${nonce()}`;
    // The shape DescribeJobs returned for finished jobs: the override
    // variables, the job definition declaring none.
    const container = {
      environment: [
        { name: "NARGO_HOME", value: "/root/nargo" },
        { name: "GIT_URL", value: githubUrl },
        { name: "AZTEC_VERSION", value: "v6.0.0" },
        { name: "GIT_COMMIT", value: commitHash },
        { name: "SUB_PATH", value: subPath },
        { name: "RESULT_UPLOAD_URL", value: uploadUrl },
      ],
    };
    const details: Record<string, Record<string, unknown>> = {
      running: { status: "RUNNING", container },
      finishing: { status: "SUCCEEDED", stoppedAt: since.getTime() + 3 },
      "succeeded-since": {
        status: "SUCCEEDED",
        stoppedAt: since.getTime(),
        container,
      },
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
    const backend = batchBackend();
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
    // The others predate these variables.
    expect(
      Object.fromEntries(
        recovered.map((job) => [
          job.jobId,
          [job.commitHash, job.subPath, job.readerNonce],
        ]),
      ),
    ).toEqual({
      running: [commitHash, subPath, undefined],
      finishing: [undefined, undefined, undefined],
      "succeeded-since": [commitHash, subPath, undefined],
      "failed-since": [undefined, undefined, undefined],
      "failed-unstarted": [undefined, undefined, undefined],
    });
    expect(pathsContaining(loggedCalls(), uploadUrl)).toEqual([]);
  });

  it("keeps the exit code a recovered Batch job's description gave when its later description fails", async () => {
    let descriptions = 0;
    mocks.batchSend
      .mockReset()
      .mockImplementation(
        (command: {
          constructor: { name: string };
          input: { jobStatus?: string };
        }) => {
          if (command.constructor.name === "ListJobsCommand") {
            return Promise.resolve({
              jobSummaryList:
                command.input.jobStatus === "FAILED"
                  ? [
                      {
                        jobId: "upload-failed",
                        jobName: "compile-upload-failed",
                        stoppedAt: since.getTime(),
                      },
                    ]
                  : [],
            });
          }
          descriptions += 1;
          return descriptions > 1
            ? Promise.reject(new Error("throttled"))
            : Promise.resolve({
                jobs: [
                  {
                    jobId: "upload-failed",
                    jobName: "compile-upload-failed",
                    status: "FAILED",
                    stoppedAt: since.getTime(),
                    tags: {
                      "chicmoz-job-id": "upload-failed",
                      "chicmoz-l2-network": "sandbox",
                    },
                    container: { exitCode: 75, logStreamName: "stream" },
                  },
                ],
              });
        },
      );
    const backend = batchBackend();
    await backend.init();

    const [recovered] = await backend.recoverActiveJobs(since);

    expect(recovered).toBeDefined();
    expect(await backend.readLogs(recovered)).toEqual({
      exitCode: 75,
      outOfMemory: false,
      platformStopped: false,
    });
  });

  it("recovers a Batch job that a retry takes from RUNNING back to RUNNABLE between the listings", async () => {
    let status = "RUNNING";
    mocks.batchSend
      .mockReset()
      .mockImplementation(
        (command: {
          constructor: { name: string };
          input: { jobStatus?: string; jobs?: string[] };
        }) => {
          if (command.constructor.name === "ListJobsCommand") {
            const listed = command.input.jobStatus === status;
            // Reclaimed once the RUNNABLE listing has passed it by.
            if (command.input.jobStatus === "RUNNABLE") {
              status = "RUNNABLE";
            }
            return Promise.resolve({
              jobSummaryList: listed
                ? [{ jobId: "retried", jobName: "compile-retried" }]
                : [],
            });
          }
          return Promise.resolve({
            jobs: (command.input.jobs ?? []).map((id) => ({
              jobId: id,
              jobName: `compile-${id}`,
              status,
              tags: { "chicmoz-job-id": id, "chicmoz-l2-network": "sandbox" },
            })),
          });
        },
      );
    const backend = batchBackend();
    await backend.init();

    const recovered = await backend.recoverActiveJobs(since);

    expect(recovered.map(({ jobId, finished }) => [jobId, finished])).toEqual([
      ["retried", undefined],
    ]);
  });

  // Each read fails alone, after a RUNNING job was listed.
  it.each([
    "a later status's listing",
    "a listing's next page",
    "a description",
  ])("rejects a Batch recovery when %s fails", async (failing) => {
    const failure = new Error(`${failing} failed`);
    mocks.batchSend
      .mockReset()
      .mockImplementation(
        (command: {
          constructor: { name: string };
          input: { jobStatus?: string; nextToken?: string; jobs?: string[] };
        }) => {
          const { jobStatus, nextToken, jobs = [] } = command.input;
          if (command.constructor.name === "DescribeJobsCommand") {
            return failing === "a description"
              ? Promise.reject(failure)
              : Promise.resolve({
                  jobs: jobs.map((id) => ({
                    jobId: id,
                    jobName: `compile-${id}`,
                    status: "RUNNING",
                    tags: {
                      "chicmoz-job-id": id,
                      "chicmoz-l2-network": "sandbox",
                    },
                  })),
                });
          }
          if (
            (failing === "a later status's listing" &&
              jobStatus === "SUCCEEDED") ||
            (failing === "a listing's next page" && nextToken === "page-2")
          ) {
            return Promise.reject(failure);
          }
          return Promise.resolve(
            jobStatus === "RUNNING" && !nextToken
              ? {
                  jobSummaryList: [
                    { jobId: "running", jobName: "compile-running" },
                  ],
                  nextToken: "page-2",
                }
              : { jobSummaryList: [] },
          );
        },
      );
    const backend = batchBackend();
    await backend.init();

    await expect(backend.recoverActiveJobs(since)).rejects.toBe(failure);
  });

  it("rejects a Batch recovery whose read throws at once, leaving no deadline behind", async () => {
    mocks.batchSend.mockReset().mockImplementation(() => {
      throw new Error("middleware failed");
    });
    const backend = batchBackend();
    await backend.init();

    vi.useFakeTimers();
    try {
      await expect(backend.recoverActiveJobs(since)).rejects.toThrow(
        "middleware failed",
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a Batch recovery whose description never answers, at its deadline", async () => {
    mocks.batchSend
      .mockReset()
      .mockImplementation(
        (command: {
          constructor: { name: string };
          input: { jobStatus?: string };
        }) =>
          command.constructor.name === "ListJobsCommand"
            ? Promise.resolve({
                jobSummaryList:
                  command.input.jobStatus === "RUNNING"
                    ? [{ jobId: "running", jobName: "compile-running" }]
                    : [],
              })
            : new Promise(() => undefined),
      );
    const backend = batchBackend();
    await backend.init();

    vi.useFakeTimers();
    try {
      const outcome = backend.recoverActiveJobs(since).then(
        () => "resolved",
        (error: Error) => error.message,
      );
      await settlesAfter(outcome, REQUEST_DEADLINE_MS);
      expect(await outcome).toBe(
        `Batch recovery job description took over ${REQUEST_DEADLINE_MS} ms`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves a recovery whose answers list no jobs as complete, on either backend", async () => {
    mocks.batchSend.mockReset().mockResolvedValue({ jobSummaryList: [] });
    mocks.listNamespacedJob.mockReset().mockResolvedValue({ items: [] });

    for (const backend of [batchBackend(), createK8sBackend()]) {
      await backend.init();
      expect(await backend.recoverActiveJobs(since)).toEqual([]);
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

  it("rejects a Kubernetes recovery whose listing fails", async () => {
    const failure = new Error("listing failed");
    mocks.listNamespacedJob.mockReset().mockRejectedValue(failure);
    const backend = createK8sBackend();
    await backend.init();

    await expect(backend.recoverActiveJobs(since)).rejects.toBe(failure);
  });

  it("rejects a Kubernetes recovery whose listing never answers, at its deadline", async () => {
    mocks.listNamespacedJob
      .mockReset()
      .mockReturnValue(new Promise(() => undefined));
    const backend = createK8sBackend();
    await backend.init();

    vi.useFakeTimers();
    try {
      const outcome = backend.recoverActiveJobs(since).then(
        () => "resolved",
        (error: Error) => error.message,
      );
      await settlesAfter(outcome, REQUEST_DEADLINE_MS);
      expect(await outcome).toBe(
        `Kubernetes recovery job listing took over ${REQUEST_DEADLINE_MS} ms`,
      );
    } finally {
      vi.useRealTimers();
    }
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
      const backend = batchBackend();
      await backend.init();
      // A fresh image, so this launch registers its own job definition.
      const state = {
        ...jobState(),
        compilerImage: `contract-compiler:${randomUUID()}`,
      };

      await backend.launch(state, "echo compile-ran", running);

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
        // The upload step finds no artifact.
        job: { status: 1, stdout: "compile-ran\nNO_ARTIFACT_FOUND\n" },
        placeholder: { status: 0, stdout: "chicmoz-compiler-placeholder\n" },
      });
    }, 60_000);

    it("ends a job stopped as Fargate stops a task with SIGKILL, never with an exit code its script fails with", async () => {
      stubBatch();
      const backend = batchBackend();
      await backend.init();
      const state = jobState();
      await backend.launch(state, "echo compile-started && sleep 60", running);
      const [submit] = sentInputs<SubmitJobCommandInput>(
        "SubmitJobCommand",
      ).filter((input) => input.jobName === state.backendJobName);
      const name = `chicmoz-batch-entrypoint-test-${randomUUID()}`;
      containers.push(name);
      const started = docker([
        "run",
        "--detach",
        "--name",
        name,
        "--network",
        "none",
        image,
        ...(submit?.containerOverrides?.command ?? []),
      ]);
      expect(started.status, started.stderr).toBe(0);
      await vi.waitFor(
        () =>
          expect(docker(["logs", name]).stdout).toContain("compile-started"),
        { timeout: 30_000, interval: 200 },
      );

      // SIGTERM to PID 1, then SIGKILL once the stop timeout passes.
      const stopped = docker(["stop", "-t", "1", name]);

      expect(stopped.status, stopped.stderr).toBe(0);
      expect(
        docker(["inspect", "--format", "{{.State.ExitCode}}", name]).stdout,
      ).toBe("137\n");
      expect(docker(["logs", name]).stdout).toBe("compile-started\n");
    }, 60_000);

    it("keeps the upload URL out of the compile step's environment and hands it to the upload step", async () => {
      stubBatch();
      const backend = batchBackend();
      await backend.init();
      const state = jobState();

      // `env` runs as a process the compile starts; the shell's own line
      // shows the upload step's variable is set.
      await backend.launch(
        state,
        'env && echo "upload:${result_upload_url:+set}" && mkdir -p /output/artifact && echo {} > /output/artifact/artifact.json',
        running,
      );

      const [submit] = sentInputs<SubmitJobCommandInput>(
        "SubmitJobCommand",
      ).filter((input) => input.jobName === state.backendJobName);
      const url = uploadUrlOf(submit);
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
      // With no network, the upload fails.
      expect(job.status, job.stderr).toBe(RESULT_UPLOAD_EXIT_CODE);
      const [compileEnvironment, uploadOutput = ""] =
        job.stdout.split("upload:");
      expect(compileEnvironment).toContain(`GIT_URL=${githubUrl}`);
      expect(compileEnvironment).not.toContain("RESULT_UPLOAD_URL");
      expect(uploadOutput.split("\n").slice(0, 2)).toEqual([
        "set",
        "===STAGE:RESULT_UPLOAD===",
      ]);
      expect(`${job.stdout}${job.stderr}`).not.toContain(url.hostname);
      expect(`${job.stdout}${job.stderr}`).not.toContain(
        url.searchParams.get("X-Amz-Signature"),
      );
    }, 60_000);
  },
);

// The default k8s reader image, and a Debian one, whose gzip, base64 and
// sha256sum are GNU's rather than BusyBox's.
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
    // The job clones this volume's repository instead of GitHub, and leaves
    // its artifact in the other.
    const source = `chicmoz-compile-source-${randomUUID()}`;
    const output = `chicmoz-compile-output-${randomUUID()}`;
    const containers: string[] = [];

    afterAll(() => {
      if (containers.length > 0) {
        docker(["rm", "--force", ...containers]);
      }
      docker(["volume", "rm", "--force", source, output]);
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
      const backend = batchBackend();
      await backend.init();
      const state: JobState = {
        ...jobState(),
        githubUrl: "/source",
        gitRef: undefined,
        subPath: undefined,
        commitHash: seededCommit,
        compilerImage,
      };
      await backend.launch(state, buildCompileScript(state.subPath), running);
      const [submit] = sentInputs<SubmitJobCommandInput>(
        "SubmitJobCommand",
      ).filter((input) => input.jobName === state.backendJobName);

      const job = runOffline(
        [
          "--volume",
          `${source}:/source:ro`,
          "--volume",
          `${output}:/output`,
          ...(submit?.containerOverrides?.environment ?? []).flatMap(
            ({ name = "", value = "" }) => ["--env", `${name}=${value}`],
          ),
          compilerImage,
          ...(submit?.containerOverrides?.command ?? []),
        ],
        600_000,
      );
      // The compile succeeded; with no network, the upload did not.
      expect(
        job.status,
        `${job.stdout.slice(-4000)}\n${job.stderr.slice(-4000)}`,
      ).toBe(RESULT_UPLOAD_EXIT_CODE);
      expect(job.stdout).toContain("===STAGE:RESULT_UPLOAD===");
      const handoff = runOffline([
        "--volume",
        `${output}:/output:ro`,
        compilerImage,
        "cat /output/artifact/artifact.json",
      ]);
      expect(handoff.status, handoff.stderr).toBe(0);

      // Keys derived from the wrong CRS points would differ from the committed ones.
      const compiled = JSON.parse(handoff.stdout) as Artifact & {
        chicmozSeeded?: boolean;
      };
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

type Run = { status: number | null; stdout: string; stderr: string };

/** Runs `command` without blocking this process, so an HTTP fixture in it can answer. */
const runAsync = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<Run> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

// Standalone on a staged artifact, so it runs on any compiler image tag.
describe("result upload step against an HTTP fixture", () => {
  const artifact = readFileSync(
    fileURLToPath(
      new URL(
        "../../../event-cannon/src/contract-projects/ExplorerShowcase/target/explorer_showcase-ExplorerShowcase.json",
        import.meta.url,
      ),
    ),
  );
  const staged = mkdtempSync(join(tmpdir(), "upload-output-"));
  const linkedFile = mkdtempSync(join(tmpdir(), "upload-output-"));
  const linkedDir = mkdtempSync(join(tmpdir(), "upload-output-"));
  const received: { method?: string; url?: string; body: Buffer }[] = [];
  let reply = 200;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        method: request.method,
        url: request.url,
        body: Buffer.concat(chunks),
      });
      response.writeHead(
        reply,
        reply === 307 ? { location: "/redirected" } : {},
      );
      response.end();
    });
  });
  let origin = "";
  let refusedOrigin = "";
  const containers: string[] = [];
  // The path and query stand in for a presigned URL's.
  const UPLOAD_PATH = `/sandbox/compile-job/${commitHash}.json`;
  const UPLOAD_QUERY = `?X-Amz-Signature=${"5".repeat(64)}`;

  beforeAll(async () => {
    mkdirSync(join(staged, "artifact"));
    writeFileSync(join(staged, "artifact", "artifact.json"), artifact);
    mkdirSync(join(linkedFile, "artifact"));
    writeFileSync(join(linkedFile, "elsewhere.json"), "{}");
    symlinkSync(
      "../elsewhere.json",
      join(linkedFile, "artifact", "artifact.json"),
    );
    mkdirSync(join(linkedDir, "elsewhere"));
    writeFileSync(join(linkedDir, "elsewhere", "artifact.json"), "{}");
    symlinkSync("elsewhere", join(linkedDir, "artifact"));
    // A port that was just free, so nothing listens on it.
    const closed = createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, "127.0.0.1", resolve),
    );
    refusedOrigin = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise((resolve) => closed.close(resolve));
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (containers.length > 0) {
      docker(["rm", "--force", ...containers]);
    }
    await new Promise((resolve) => server.close(resolve));
    for (const dir of [staged, linkedFile, linkedDir]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const script = (outputDir: string) =>
    `set -e\nresult_upload_url="$RESULT_UPLOAD_URL"\nunset RESULT_UPLOAD_URL\n${buildUploadStep().replaceAll("/output", outputDir)}`;

  const runners = [
    [
      "the host's shell",
      process.platform !== "linux",
      (outputDir: string, url: string) =>
        runAsync("/bin/sh", ["-c", script(outputDir)], {
          ...process.env,
          RESULT_UPLOAD_URL: url,
        }),
    ],
    [
      "the compiler image",
      !compilerImage,
      (outputDir: string, url: string) => {
        const name = `chicmoz-upload-test-${randomUUID()}`;
        containers.push(name);
        // `--env NAME` passes the URL from this environment, not the command line.
        return runAsync(
          "docker",
          [
            "run",
            "--rm",
            "--name",
            name,
            "--network",
            "host",
            "--env",
            "RESULT_UPLOAD_URL",
            "--volume",
            `${outputDir}:/output:ro`,
            "--entrypoint",
            "/bin/sh",
            compilerImage,
            "-c",
            script("/output"),
          ],
          { ...process.env, RESULT_UPLOAD_URL: url },
        );
      },
    ],
  ] as const;

  for (const [where, skip, run] of runners) {
    describe.skipIf(skip)(`in ${where}`, () => {
      const upload = async (
        outputDir: string,
        url = `${origin}${UPLOAD_PATH}${UPLOAD_QUERY}`,
      ) => {
        received.length = 0;
        const result = await run(outputDir, url);
        for (const part of ["127.0.0.1", UPLOAD_PATH, UPLOAD_QUERY]) {
          expect(`${result.stdout}${result.stderr}`).not.toContain(part);
        }
        return result;
      };

      it("stores the staged artifact's exact bytes on a 200 and exits 0", async () => {
        reply = 200;

        const result = await upload(staged);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe("===STAGE:RESULT_UPLOAD===\n");
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          method: "PUT",
          url: `${UPLOAD_PATH}${UPLOAD_QUERY}`,
        });
        expect(received[0]?.body.equals(artifact)).toBe(true);
      }, 120_000);

      it.each([307, 403])(
        "exits 75 on a %i, following no redirect",
        async (status) => {
          reply = status;

          const result = await upload(staged);

          expect(result.status, result.stderr).toBe(RESULT_UPLOAD_EXIT_CODE);
          expect(result.stdout).toBe(
            `===STAGE:RESULT_UPLOAD===\nResult upload failed: HTTP ${status} (curl exit 0)\n`,
          );
          expect(received.map(({ url }) => url)).toEqual([
            `${UPLOAD_PATH}${UPLOAD_QUERY}`,
          ]);
        },
        120_000,
      );

      it("exits 75 when the connection is refused", async () => {
        const result = await upload(
          staged,
          `${refusedOrigin}${UPLOAD_PATH}${UPLOAD_QUERY}`,
        );

        expect(result.status, result.stderr).toBe(RESULT_UPLOAD_EXIT_CODE);
        expect(result.stdout).toBe(
          "===STAGE:RESULT_UPLOAD===\nResult upload failed: HTTP 000 (curl exit 7)\n",
        );
      }, 120_000);

      it.each([
        ["a linked artifact", linkedFile],
        ["a linked /output/artifact", linkedDir],
      ])(
        "refuses %s before the upload stage",
        async (_, outputDir) => {
          reply = 200;

          const result = await upload(outputDir);

          expect(result.status).toBe(1);
          expect(result.stdout).toBe("NO_ARTIFACT_FOUND\n");
          expect(received).toEqual([]);
        },
        120_000,
      );
    });
  }
});
