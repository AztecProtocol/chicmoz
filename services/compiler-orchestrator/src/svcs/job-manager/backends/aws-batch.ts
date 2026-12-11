import {
  BatchClient,
  DescribeJobDefinitionsCommand,
  DescribeJobsCommand,
  ListJobsCommand,
  RegisterJobDefinitionCommand,
  SubmitJobCommand,
  type JobStatus,
} from "@aws-sdk/client-batch";
import {
  CloudWatchLogsClient,
  GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { gzipSync } from "node:zlib";
import { logger } from "../../../logger.js";
import {
  AWS_BATCH_EXECUTION_ROLE_ARN,
  AWS_BATCH_JOB_DEF_PREFIX,
  AWS_BATCH_JOB_QUEUE,
  AWS_BATCH_LOG_GROUP,
  JOB_CPU_LIMIT,
  JOB_MEMORY_LIMIT,
  JOB_TIMEOUT_SECONDS,
  L2_NETWORK_ID,
  MAX_CONCURRENT_JOBS,
} from "../../../environment.js";
import {
  type CompileBackend,
  GIT_COMMIT_ENV,
  type JobLogs,
  type JobScripts,
  type JobState,
  MAX_JOB_LOG_BYTES,
  READER_NONCE_ENV,
  SUB_PATH_ENV,
  valueOf,
} from "../backend.js";
import { readerMarker } from "../job-output.js";
import {
  DeadlinePassed,
  LOG_READ_DEADLINE_MS,
  withDeadline,
} from "./deadline.js";

// Same identifying metadata as the k8s backend's labels/annotations, carried
// as Batch job tags so restart recovery can rebuild JobState.
const TAG_JOB_ID = "chicmoz-job-id";
const TAG_NETWORK_ID = "chicmoz-l2-network";
const TAG_CONTRACT_CLASS_ID = "chicmoz-contract-class-id";
const TAG_VERSION = "chicmoz-version";
const TAG_GITHUB_URL = "chicmoz-github-url";
const TAG_AZTEC_VERSION = "chicmoz-aztec-version";
const TAG_COMPILER_IMAGE = "chicmoz-compiler-image";
const NETWORK_TAG_VALUE = L2_NETWORK_ID.toLowerCase();

const ACTIVE_JOB_STATUSES: JobStatus[] = [
  "SUBMITTED",
  "PENDING",
  "RUNNABLE",
  "STARTING",
  "RUNNING",
];
const FINISHED_JOB_STATUSES: JobStatus[] = ["SUCCEEDED", "FAILED"];

// The SDK's handler timeouts do not bound a response body, so each read has
// its own deadline. Writes get only a connection timeout: one cut off after it
// was sent could be retried and submit a job twice.
const CONNECTION_TIMEOUT_MS = 10_000;
export const REQUEST_DEADLINE_MS = 30_000;

type BatchJobHandle = {
  batchJobId: string;
  logStreamName?: string;
  statusReason?: string;
  containerReason?: string;
  exitCode?: number;
  stoppedAt?: number;
};

let batchClient: BatchClient;
let logsClient: CloudWatchLogsClient;

const jobHandles = new Map<string, BatchJobHandle>();
const jobDefinitionCache = new Map<string, string>();

// Fargate accepts a fixed vCPU menu; round the configured limit up to the
// nearest valid size so k8s-style values ("500m", "2") keep working.
const FARGATE_VCPU_STEPS = [0.25, 0.5, 1, 2, 4, 8, 16];

const toFargateVcpu = (cpuLimit: string): number => {
  const requested = cpuLimit.endsWith("m")
    ? Number(cpuLimit.slice(0, -1)) / 1000
    : Number(cpuLimit);
  const vcpu = FARGATE_VCPU_STEPS.find((step) => step >= requested);
  return vcpu ?? FARGATE_VCPU_STEPS[FARGATE_VCPU_STEPS.length - 1];
};

const toFargateMemoryMib = (memoryLimit: string, vcpu: number): number => {
  let mib: number;
  if (memoryLimit.endsWith("Gi")) {
    mib = Number(memoryLimit.slice(0, -2)) * 1024;
  } else if (memoryLimit.endsWith("Mi")) {
    mib = Number(memoryLimit.slice(0, -2));
  } else {
    mib = Number(memoryLimit) / (1024 * 1024);
  }
  // Fargate constrains memory per vCPU tier; clamp into the valid band.
  const minByVcpu: Record<number, number> = {
    0.25: 512,
    0.5: 1024,
    1: 2048,
    2: 4096,
    4: 8192,
    8: 16384,
    16: 32768,
  };
  const maxByVcpu: Record<number, number> = {
    0.25: 2048,
    0.5: 4096,
    1: 8192,
    2: 16384,
    4: 30720,
    8: 61440,
    16: 122880,
  };
  const min = minByVcpu[vcpu] ?? 4096;
  const max = maxByVcpu[vcpu] ?? 16384;
  const clamped = Math.min(Math.max(mib, min), max);
  // Whole GiB increments keep every tier happy.
  return Math.ceil(clamped / 1024) * 1024 > max
    ? max
    : Math.ceil(clamped / 1024) * 1024;
};

const sanitizeDefinitionName = (image: string): string => {
  const tag = image.includes(":")
    ? image.slice(image.lastIndexOf(":") + 1)
    : "latest";
  return `${AWS_BATCH_JOB_DEF_PREFIX}-${NETWORK_TAG_VALUE}-${tag}`
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .substring(0, 128);
};

const ensureJobDefinition = async (
  compilerImage: string,
  signal: AbortSignal,
): Promise<string> => {
  const cached = jobDefinitionCache.get(compilerImage);
  if (cached) {
    return cached;
  }

  const definitionName = sanitizeDefinitionName(compilerImage);

  const existing = await withDeadline(
    REQUEST_DEADLINE_MS,
    `Batch job definition read for ${definitionName}`,
    (abortSignal) =>
      batchClient.send(
        new DescribeJobDefinitionsCommand({
          jobDefinitionName: definitionName,
          status: "ACTIVE",
        }),
        { abortSignal },
      ),
  );
  const match = (existing.jobDefinitions ?? [])
    .sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))
    .find((def) => def.containerProperties?.image === compilerImage);
  if (match?.jobDefinitionArn) {
    jobDefinitionCache.set(compilerImage, match.jobDefinitionArn);
    return match.jobDefinitionArn;
  }

  const vcpu = toFargateVcpu(JOB_CPU_LIMIT);
  const memoryMib = toFargateMemoryMib(JOB_MEMORY_LIMIT, vcpu);

  signal.throwIfAborted();
  logger.info(
    `Registering Batch job definition ${definitionName} (image=${compilerImage} vcpu=${vcpu} memoryMib=${memoryMib})`,
  );
  const registered = await batchClient.send(
    new RegisterJobDefinitionCommand({
      jobDefinitionName: definitionName,
      type: "container",
      platformCapabilities: ["FARGATE"],
      retryStrategy: { attempts: 1 },
      containerProperties: {
        image: compilerImage,
        executionRoleArn: AWS_BATCH_EXECUTION_ROLE_ARN,
        // Placeholder; the real compile command arrives via containerOverrides.
        command: ["echo chicmoz-compiler-placeholder"],
        resourceRequirements: [
          { type: "VCPU", value: String(vcpu) },
          { type: "MEMORY", value: String(memoryMib) },
        ],
        networkConfiguration: { assignPublicIp: "ENABLED" },
        fargatePlatformConfiguration: { platformVersion: "LATEST" },
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": AWS_BATCH_LOG_GROUP,
            "awslogs-stream-prefix": "compile",
          },
        },
      },
    }),
  );

  if (!registered.jobDefinitionArn) {
    throw new Error(`Failed to register job definition ${definitionName}`);
  }
  jobDefinitionCache.set(compilerImage, registered.jobDefinitionArn);
  return registered.jobDefinitionArn;
};

const buildCombinedScript = (scripts: JobScripts): string =>
  [
    "set -e",
    // Kept in a variable the shell does not export, so no process the compile
    // starts inherits the reader's nonce in its environment.
    `reader_nonce="$${READER_NONCE_ENV}"`,
    `unset ${READER_NONCE_ENV}`,
    // The k8s backend provides /output as a volume; on Fargate the compile
    // and reader phases share one container filesystem instead.
    "mkdir -p /output /workspace",
    // The reader runs only after the whole compile script succeeded.
    `${scripts.compileScript} || exit 1`,
    `${READER_NONCE_ENV}="$reader_nonce"`,
    scripts.readerScript,
  ].join("\n");

/** Batch refuses a job whose containerOverrides, command and environment as
 * JSON, pass 8192 characters, and the script alone comes close. So the script
 * travels gzipped in base64; the compiler image's node unpacks it in memory and
 * `sh -c` runs it, as the entrypoint ran it inline. */
export const BATCH_OVERRIDES_LIMIT = 8192;
const UNPACK_SCRIPT = `node -e 'process.stdout.write(require("zlib").gunzipSync(Buffer.from(process.argv[1], "base64")))'`;

const buildBatchCommand = (scripts: JobScripts): string => {
  const packed = gzipSync(buildCombinedScript(scripts), { level: 9 });
  return `script=$(${UNPACK_SCRIPT} ${packed.toString("base64")}) && exec /bin/sh -c "$script"`;
};

const launch = async (
  state: JobState,
  scripts: JobScripts,
  signal: AbortSignal,
): Promise<void> => {
  signal.throwIfAborted();
  const jobDefinitionArn = await ensureJobDefinition(
    state.compilerImage,
    signal,
  );
  signal.throwIfAborted();

  const response = await batchClient.send(
    new SubmitJobCommand({
      jobName: state.backendJobName,
      jobQueue: AWS_BATCH_JOB_QUEUE,
      jobDefinition: jobDefinitionArn,
      timeout: { attemptDurationSeconds: JOB_TIMEOUT_SECONDS },
      propagateTags: true,
      tags: {
        [TAG_JOB_ID]: state.jobId,
        [TAG_NETWORK_ID]: NETWORK_TAG_VALUE,
        [TAG_CONTRACT_CLASS_ID]: state.contractClassId,
        [TAG_VERSION]: String(state.version),
        [TAG_GITHUB_URL]: state.githubUrl,
        [TAG_AZTEC_VERSION]: state.aztecVersion,
        [TAG_COMPILER_IMAGE]: state.compilerImage,
      },
      containerOverrides: {
        // Batch `command` is the container's CMD, run by the compiler image's
        // ENTRYPOINT (`/bin/sh -c`), so it carries only the script.
        command: [buildBatchCommand(scripts)],
        environment: [
          { name: "NARGO_HOME", value: "/root/nargo" },
          { name: "GIT_URL", value: state.githubUrl },
          { name: "AZTEC_VERSION", value: state.aztecVersion },
          ...(state.commitHash
            ? [{ name: GIT_COMMIT_ENV, value: state.commitHash }]
            : []),
          ...(state.subPath
            ? [{ name: SUB_PATH_ENV, value: state.subPath }]
            : []),
          ...(state.readerNonce
            ? [{ name: READER_NONCE_ENV, value: state.readerNonce }]
            : []),
        ],
      },
    }),
  );

  if (!response.jobId) {
    throw new Error("Batch SubmitJob returned no jobId");
  }
  jobHandles.set(state.jobId, { batchJobId: response.jobId });
  logger.info(
    `Submitted Batch job: ${state.backendJobName} (batchJobId=${response.jobId})`,
  );
};

const describeJob = async (
  state: JobState,
  abortSignal: AbortSignal,
): Promise<{ handle: BatchJobHandle; status?: JobStatus } | undefined> => {
  const handle = jobHandles.get(state.jobId);
  if (!handle) {
    return undefined;
  }

  const described = await batchClient.send(
    new DescribeJobsCommand({ jobs: [handle.batchJobId] }),
    { abortSignal },
  );
  const job = described.jobs?.[0];
  if (!job) {
    return { handle };
  }

  const lastAttempt = job.attempts?.[job.attempts.length - 1];
  handle.logStreamName =
    job.container?.logStreamName ??
    lastAttempt?.container?.logStreamName ??
    handle.logStreamName;
  handle.statusReason = job.statusReason ?? handle.statusReason;
  handle.containerReason =
    job.container?.reason ??
    lastAttempt?.container?.reason ??
    handle.containerReason;
  handle.exitCode =
    job.container?.exitCode ??
    lastAttempt?.container?.exitCode ??
    handle.exitCode;
  handle.stoppedAt = job.stoppedAt ?? handle.stoppedAt;

  return { handle, status: job.status };
};

const checkStatus = async (
  state: JobState,
): Promise<"running" | "succeeded" | "failed"> => {
  try {
    const described = await withDeadline(
      REQUEST_DEADLINE_MS,
      `Batch status read for jobId=${state.jobId}`,
      (abortSignal) => describeJob(state, abortSignal),
    );
    if (!described) {
      logger.error(
        `No Batch job handle for jobId=${state.jobId}; marking failed`,
      );
      return "failed";
    }

    if (described.status === "SUCCEEDED") {
      return "succeeded";
    }
    if (described.status === "FAILED") {
      return "failed";
    }
    return "running";
  } catch (e) {
    // A timed-out read says nothing about the job.
    if (e instanceof DeadlinePassed || (e as Error).name === "TimeoutError") {
      logger.warn(
        `Batch status read for jobId=${state.jobId} timed out (${(e as Error).message}); asking again at the next poll`,
      );
      return "running";
    }
    logger.error(
      `Error checking Batch job status for ${state.backendJobName}: ${(e as Error).message}`,
    );
    return "failed";
  }
};

// What CloudWatch Logs counts for each event besides its message; counting it
// also bounds how many events a read holds.
const PER_EVENT_BYTES = 26;
// Full pages of 10,000 events pass MAX_JOB_LOG_BYTES after about 65; pages can
// be short or empty, so this bounds the work rather than what a read needs.
const MAX_LOG_PAGES = 200;

const readLogStream = async (
  logStreamName: string,
  abortSignal: AbortSignal,
): Promise<{
  text: string;
  events: number;
  pages: number;
  overLimit: boolean;
}> => {
  const messages: string[] = [];
  let nextToken: string | undefined;
  let pages = 0;
  let bytes = 0;
  // Cut off at its deadline, a read holds nothing more: the SDK can keep a
  // call going past the signal, and the next job's read may start meanwhile.
  const drop = () => {
    messages.length = 0;
  };
  abortSignal.addEventListener("abort", drop);

  try {
    for (;;) {
      pages += 1;
      if (pages > MAX_LOG_PAGES) {
        throw new Error(
          `Log stream ${logStreamName} passed ${MAX_LOG_PAGES} pages`,
        );
      }
      const response = await logsClient.send(
        new GetLogEventsCommand({
          logGroupName: AWS_BATCH_LOG_GROUP,
          logStreamName,
          startFromHead: true,
          nextToken,
        }),
        { abortSignal },
      );
      abortSignal.throwIfAborted();

      for (const event of response.events ?? []) {
        if (event.message !== undefined) {
          bytes += Buffer.byteLength(event.message) + PER_EVENT_BYTES;
          if (bytes > MAX_JOB_LOG_BYTES) {
            return {
              text: messages.join("\n"),
              events: messages.length,
              pages,
              overLimit: true,
            };
          }
          messages.push(event.message);
        }
      }

      if (
        !response.nextForwardToken ||
        response.nextForwardToken === nextToken
      ) {
        break;
      }
      nextToken = response.nextForwardToken;
    }

    return {
      text: messages.join("\n"),
      events: messages.length,
      pages,
      overLimit: false,
    };
  } finally {
    abortSignal.removeEventListener("abort", drop);
  }
};

// Batch's documented container reason for a memory kill.
const ranOutOfMemory = (handle?: BatchJobHandle): boolean =>
  handle?.containerReason?.startsWith("OutOfMemoryError") === true;

// When a status call last saw the job stop, kept through failed reads.
const stoppedAt = (state: JobState): Date | undefined => {
  const at = jobHandles.get(state.jobId)?.stoppedAt;
  return at === undefined ? undefined : new Date(at);
};

const readLogs = async (state: JobState): Promise<JobLogs> => {
  try {
    return await withDeadline(
      LOG_READ_DEADLINE_MS,
      `Batch log read for jobId=${state.jobId}`,
      (abortSignal) => readJobLogs(state, abortSignal),
    );
  } catch (error) {
    logger.warn(
      `Failed to read Batch job logs for jobId=${state.jobId}: ${(error as Error).message}`,
    );
    return { finishedAt: stoppedAt(state) };
  }
};

const readJobLogs = async (
  state: JobState,
  abortSignal: AbortSignal,
): Promise<JobLogs> => {
  const described = await describeJob(state, abortSignal);
  const handle = described?.handle;
  if (!handle?.logStreamName) {
    return {
      diagnostics: handle?.statusReason,
      outOfMemory: ranOutOfMemory(handle),
      finishedAt: stoppedAt(state),
    };
  }

  const {
    text: fullLog,
    events,
    pages,
    overLimit,
  } = await readLogStream(handle.logStreamName, abortSignal);
  logger.info(
    `Read ${events} log events in ${pages} pages for jobId=${state.jobId}${overLimit ? `, stopping at ${MAX_JOB_LOG_BYTES} bytes` : ""}`,
  );

  // The compile and reader phases share one log stream, split as the k8s
  // backend's are. The reader runs last: its block starts at the last line
  // that is exactly its start marker, the first line of the log included, as
  // a read can start there with earlier events not yet served.
  const readerStart =
    state.readerNonce &&
    readerMarker("ARTIFACT_GZIP_BASE64_START", state.readerNonce);
  const markerLine = readerStart
    ? fullLog.lastIndexOf(`\n${readerStart}\n`)
    : -1;
  const markerIndex =
    markerLine >= 0
      ? markerLine + 1
      : readerStart && fullLog.startsWith(`${readerStart}\n`)
        ? 0
        : -1;
  const compileLog = markerIndex >= 0 ? fullLog.slice(0, markerIndex) : fullLog;
  const readerLog = markerIndex >= 0 ? fullLog.slice(markerIndex) : undefined;

  const diagnostics = [
    handle.statusReason,
    handle.containerReason,
    handle.exitCode !== undefined ? `exitCode=${handle.exitCode}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    compileLog: compileLog.trim() || undefined,
    readerLog,
    diagnostics: diagnostics || undefined,
    outOfMemory: ranOutOfMemory(handle),
    finishedAt: stoppedAt(state),
    overLimit: overLimit || undefined,
  };
};

const getFailureReason = async (state: JobState): Promise<string> => {
  try {
    const described = await withDeadline(
      REQUEST_DEADLINE_MS,
      `Batch failure read for jobId=${state.jobId}`,
      (abortSignal) => describeJob(state, abortSignal),
    );
    const handle = described?.handle;
    if (!handle) {
      return "unable to read job status";
    }

    const reason = [handle.statusReason, handle.containerReason]
      .filter(Boolean)
      .join(": ");

    if (/timed? ?out|deadline|duration exceeded/i.test(reason)) {
      return "timeout";
    }
    return reason || "unknown failure";
  } catch {
    return "unable to read job status";
  }
};

// A job that failed before it ran has no stop time.
const stoppedAtOf = (job: { stoppedAt?: number; createdAt?: number }) =>
  job.stoppedAt ?? job.createdAt ?? 0;

const recoverActiveJobsFromBatch = async (
  finishedSince: Date,
): Promise<JobState[]> => {
  logger.info("Recovering active compile jobs from AWS Batch...");
  const recoveredJobs: JobState[] = [];

  // A job can change status between two listings.
  const listedIds = new Set<string>();
  for (const jobStatus of [...ACTIVE_JOB_STATUSES, ...FINISHED_JOB_STATUSES]) {
    // One status that cannot be listed leaves the jobs the others found.
    try {
      let nextToken: string | undefined;
      do {
        const listed = await withDeadline(
          REQUEST_DEADLINE_MS,
          `Batch ${jobStatus} job listing`,
          (abortSignal) =>
            batchClient.send(
              new ListJobsCommand({
                jobQueue: AWS_BATCH_JOB_QUEUE,
                jobStatus,
                nextToken,
              }),
              { abortSignal },
            ),
        );
        for (const summary of listed.jobSummaryList ?? []) {
          if (!summary.jobId || !summary.jobName?.startsWith("compile-")) {
            continue;
          }
          if (
            FINISHED_JOB_STATUSES.includes(jobStatus) &&
            stoppedAtOf(summary) < finishedSince.getTime()
          ) {
            continue;
          }
          listedIds.add(summary.jobId);
        }
        nextToken = listed.nextToken;
      } while (nextToken);
    } catch (e) {
      logger.error(
        `Failed to list ${jobStatus} Batch jobs: ${(e as Error).message}`,
      );
    }
  }

  try {
    const ids = Array.from(listedIds);
    for (let i = 0; i < ids.length; i += 100) {
      const described = await withDeadline(
        REQUEST_DEADLINE_MS,
        "Batch recovery job description",
        (abortSignal) =>
          batchClient.send(
            new DescribeJobsCommand({ jobs: ids.slice(i, i + 100) }),
            { abortSignal },
          ),
      );
      for (const job of described.jobs ?? []) {
        const tags = job.tags ?? {};
        const jobId = tags[TAG_JOB_ID];
        if (
          !jobId ||
          tags[TAG_NETWORK_ID] !== NETWORK_TAG_VALUE ||
          !job.jobId
        ) {
          continue;
        }

        const environment = job.container?.environment ?? [];
        const state: JobState = {
          jobId,
          backendJobName: job.jobName ?? `compile-${jobId}`,
          contractClassId: tags[TAG_CONTRACT_CLASS_ID] ?? "unknown-recovery",
          version: Number(tags[TAG_VERSION]) || 0,
          githubUrl: tags[TAG_GITHUB_URL] ?? "unknown-recovery",
          aztecVersion: tags[TAG_AZTEC_VERSION] ?? "unknown-recovery",
          compilerImage: tags[TAG_COMPILER_IMAGE] ?? "unknown-recovery",
          createdAt: job.createdAt ? new Date(job.createdAt) : new Date(),
          // Batch returns the job's override environment, which only this
          // service sets: a job without these variables predates them.
          commitHash: valueOf(environment, GIT_COMMIT_ENV),
          subPath: valueOf(environment, SUB_PATH_ENV),
          readerNonce: valueOf(environment, READER_NONCE_ENV),
          // Described after it was listed, so it may have finished since.
          finished:
            job.status === "SUCCEEDED" || job.status === "FAILED"
              ? {
                  status: job.status === "SUCCEEDED" ? "succeeded" : "failed",
                  at: new Date(stoppedAtOf(job)),
                }
              : undefined,
        };
        jobHandles.set(jobId, { batchJobId: job.jobId });
        recoveredJobs.push(state);
        logger.info(
          `Recovered active Batch job: ${state.backendJobName} (jobId=${jobId})`,
        );
      }
    }

    logger.info(
      `Recovery complete. ${recoveredJobs.length} active jobs found.`,
    );
  } catch (e) {
    logger.error(
      `Failed to recover active Batch jobs: ${(e as Error).message}`,
    );
  }

  return recoveredJobs;
};

export const createAwsBatchBackend = (): CompileBackend => ({
  name: "aws-batch",
  init: () => {
    if (!AWS_BATCH_JOB_QUEUE) {
      return Promise.reject(
        new Error("AWS_BATCH_JOB_QUEUE is required for the aws-batch backend"),
      );
    }
    if (!AWS_BATCH_EXECUTION_ROLE_ARN) {
      return Promise.reject(
        new Error(
          "AWS_BATCH_EXECUTION_ROLE_ARN is required for the aws-batch backend",
        ),
      );
    }
    const requestHandler = { connectionTimeout: CONNECTION_TIMEOUT_MS };
    batchClient = new BatchClient({ requestHandler });
    logsClient = new CloudWatchLogsClient({ requestHandler });
    logger.info("AWS Batch client initialized");
    return Promise.resolve();
  },
  launch,
  checkStatus,
  readLogs,
  getFailureReason,
  recoverActiveJobs: recoverActiveJobsFromBatch,
  getConfigStr: () =>
    `AWS_BATCH_JOB_QUEUE=${AWS_BATCH_JOB_QUEUE} MAX_CONCURRENT=${MAX_CONCURRENT_JOBS} LOG_GROUP=${AWS_BATCH_LOG_GROUP}`,
});
