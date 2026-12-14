import {
  BatchClient,
  CancelJobCommand,
  DescribeJobDefinitionsCommand,
  DescribeJobsCommand,
  ListJobsCommand,
  RegisterJobDefinitionCommand,
  SubmitJobCommand,
  type BatchClientConfig,
  type JobDetail,
  type JobStatus,
  type RetryStrategy,
  type SubmitJobCommandInput,
} from "@aws-sdk/client-batch";
import {
  CloudWatchLogsClient,
  GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { type Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { logger } from "../../../logger.js";
import {
  AWS_BATCH_EXECUTION_ROLE_ARN,
  AWS_BATCH_JOB_DEF_PREFIX,
  AWS_BATCH_JOB_QUEUE,
  AWS_BATCH_LOG_GROUP,
  AWS_BATCH_OUTPUT_BUCKET,
  JOB_CPU_LIMIT,
  JOB_MEMORY_LIMIT,
  JOB_QUEUE_TIMEOUT_SECONDS,
  JOB_TIMEOUT_SECONDS,
  L2_NETWORK_ID,
  MAX_CONCURRENT_JOBS,
} from "../../../environment.js";
import {
  type CheckedJobStatus,
  type CompileBackend,
  GIT_COMMIT_ENV,
  type JobLogs,
  type JobState,
  MAX_JOB_LOG_BYTES,
  MAX_JOB_OUTPUT_BYTES,
  SUB_PATH_ENV,
  valueOf,
} from "../backend.js";
import {
  JobOutputMissing,
  JobOutputTooLarge,
  RESULT_UPLOAD_EXIT_CODE,
} from "../job-output.js";
import { ARTIFACT_FILE } from "../scripts.js";
import {
  DeadlinePassed,
  LOG_READ_DEADLINE_MS,
  pause,
  REQUEST_DEADLINE_MS,
  withDeadline,
} from "./deadline.js";
import {
  parseQueueCancelReason,
  type QueueCancel,
  queueCancelReason,
  secondsWaitingToRun,
  WAITING_TO_RUN,
} from "./queue-wait.js";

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

const FINISHED_JOB_STATUSES: JobStatus[] = ["SUCCEEDED", "FAILED"];

// The SDK's handler bounds only the connection, neither an answer nor its
// body, so each request has a deadline of its own.
const CONNECTION_TIMEOUT_MS = 10_000;

type BatchJobHandle = {
  batchJobId: string;
  /** How far along the job was in the latest description recorded: the attempts it listed, and whether it had finished. */
  attempts?: number;
  finished?: boolean;
  // The fields below describe the attempt that description's job was on.
  logStreamName?: string;
  statusReason?: string;
  attemptStatusReason?: string;
  containerReason?: string;
  exitCode?: number;
  platformStopped?: boolean;
  /** This service's cancellation, read from the failed job's own status reason. */
  queueCancel?: QueueCancel;
  /** When, on the monotonic clock, this service last asked Batch to cancel the job. */
  cancelSentAt?: number;
};

// The SDK keeps one retry quota per client. The poll, which reads every
// tracked job's status every few seconds and outlasts a failed read, has a
// client of its own, so a throttled poll leaves launches and a failed job's
// reads their retries. Restart recovery uses it too, before the poll starts.
// Cancellations have a third and SubmitJob a fourth, neither of which retries.
let batchClient: BatchClient;
let pollClient: BatchClient;
let cancelClient: BatchClient;
let submitClient: BatchClient;
let logsClient: CloudWatchLogsClient;
let s3Client: S3Client;
// Added to every S3 client's configuration; empty in production.
let s3Config: S3ClientConfig = {};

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
    signal,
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
  // With the SDK's retries: a registration carried out twice only adds a
  // revision, and the next launch reuses either.
  const registered = await withDeadline(
    REQUEST_DEADLINE_MS,
    `Batch job definition registration for ${definitionName}`,
    (abortSignal) =>
      batchClient.send(
        new RegisterJobDefinitionCommand({
          jobDefinitionName: definitionName,
          type: "container",
          platformCapabilities: ["FARGATE"],
          // Every SubmitJob sends RETRY_STRATEGY, which overrides this.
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
        { abortSignal },
      ),
    signal,
  );

  if (!registered.jobDefinitionArn) {
    throw new Error(`Failed to register job definition ${definitionName}`);
  }
  jobDefinitionCache.set(compilerImage, registered.jobDefinitionArn);
  return registered.jobDefinitionArn;
};

const RESULT_UPLOAD_URL_ENV = "RESULT_UPLOAD_URL";

/** The exit code of the job's script when the compile fails or leaves no artifact. */
const COMPILE_FAILURE_EXIT_CODE = 1;

/**
 * Shell that PUTs the artifact file to the URL in `$result_upload_url` and
 * exits RESULT_UPLOAD_EXIT_CODE unless S3 answered 200. It prints no URL, host
 * or curl text: curl's errors name the bucket's host.
 */
export const buildUploadStep = (): string =>
  [
    `if [ -L /output ] || [ -L /output/artifact ] || [ -L ${ARTIFACT_FILE} ] || [ ! -f ${ARTIFACT_FILE} ]; then echo "NO_ARTIFACT_FOUND"; exit ${COMPILE_FAILURE_EXIT_CODE}; fi`,
    `echo "===STAGE:RESULT_UPLOAD==="`,
    // -q first, so no .curlrc applies; `|| rc=$?` keeps set -e from exiting
    // before the check; no redirect is followed, so a 3xx fails.
    `rc=0`,
    `status=$(curl -q --silent --retry 2 --max-time 30 --output /dev/null --write-out '%{http_code}' --upload-file ${ARTIFACT_FILE} "$result_upload_url" 2>/dev/null) || rc=$?`,
    `if [ "$rc" -ne 0 ] || [ "$status" != 200 ]; then echo "Result upload failed: HTTP $status (curl exit $rc)"; exit ${RESULT_UPLOAD_EXIT_CODE}; fi`,
  ].join("\n");

const buildCombinedScript = (compileScript: string): string =>
  [
    "set -e",
    // Kept in a variable the shell does not export, so no process the compile
    // starts inherits the URL.
    `result_upload_url="$${RESULT_UPLOAD_URL_ENV}"`,
    `unset ${RESULT_UPLOAD_URL_ENV}`,
    // The k8s backend provides /output as a volume; on Fargate the compile
    // and the upload share one container filesystem instead.
    "mkdir -p /output /workspace",
    `${compileScript} || exit ${COMPILE_FAILURE_EXIT_CODE}`,
    buildUploadStep(),
  ].join("\n");

/** Attempts per job: a platform stop gets one retry. */
export const BATCH_JOB_ATTEMPTS = 2;

/**
 * The stop reasons Fargate gives a task it stopped itself, as Batch's status
 * reason globs: a Spot reclaim, whether or not the container had started, and
 * a task retirement, which can be immediate.
 */
const PLATFORM_STOP_STATUS_REASONS = [
  "Your Spot Task was interrupted*",
  "TERMINATION",
];

/**
 * The exit codes the job's script chooses when it fails. Its shell is PID 1,
 * where SIGTERM has no effect: a platform stop ends it with SIGKILL (137), or
 * before it starts with no exit code.
 */
const SCRIPT_FAILURE_EXIT_CODES = [
  COMPILE_FAILURE_EXIT_CODE,
  RESULT_UPLOAD_EXIT_CODE,
];

// Batch's documented container reason for a memory kill begins with it.
const OUT_OF_MEMORY_REASON = "OutOfMemoryError";

/** Whether `value` matches the Batch glob `pattern`: whole, or by prefix before a trailing `*`. */
const matchesGlob = (pattern: string, value: string | undefined): boolean =>
  value !== undefined &&
  (pattern.endsWith("*")
    ? value.startsWith(pattern.slice(0, -1))
    : value === pattern);

/**
 * Whether the platform stopped an attempt that ended with `statusReasons`,
 * `exitCode` and container reason `containerReason`, rather than its script or
 * a memory kill ending it.
 */
const stoppedByPlatform = (
  statusReasons: (string | undefined)[],
  exitCode: number | undefined,
  containerReason: string | undefined,
): boolean =>
  PLATFORM_STOP_STATUS_REASONS.some((pattern) =>
    statusReasons.some((reason) => matchesGlob(pattern, reason)),
  ) &&
  (exitCode === undefined || !SCRIPT_FAILURE_EXIT_CODES.includes(exitCode)) &&
  !containerReason?.startsWith(OUT_OF_MEMORY_REASON);

/**
 * Retries an attempt only when the platform stopped it and its script did not
 * end it first: an attempt that failed on its own exits, even one a platform
 * stop reason is also on. Batch applies the first entry that matches, retries
 * an attempt that matches none, and never retries a timed-out one. Its API
 * model allows five entries.
 */
export const RETRY_STRATEGY: RetryStrategy = {
  attempts: BATCH_JOB_ATTEMPTS,
  evaluateOnExit: [
    ...SCRIPT_FAILURE_EXIT_CODES.map((code) => ({
      onExitCode: String(code),
      action: "EXIT" as const,
    })),
    ...PLATFORM_STOP_STATUS_REASONS.map((pattern) => ({
      onStatusReason: pattern,
      action: "RETRY" as const,
    })),
    // AWS's documented entry for exiting on any other reason.
    { onReason: "*", action: "EXIT" },
  ],
};

/** Batch refuses a job whose containerOverrides, command and environment as
 * JSON, pass 8192 characters, and the script alone comes close. So the script
 * travels gzipped in base64; the compiler image's node unpacks it in memory and
 * `sh -c` runs it, as the entrypoint ran it inline. */
export const BATCH_OVERRIDES_LIMIT = 8192;
const UNPACK_SCRIPT = `node -e 'process.stdout.write(require("zlib").gunzipSync(Buffer.from(process.argv[1], "base64")))'`;

const buildBatchCommand = (compileScript: string): string => {
  const packed = gzipSync(buildCombinedScript(compileScript), { level: 9 });
  return `script=$(${UNPACK_SCRIPT} ${packed.toString("base64")}) && exec /bin/sh -c "$script"`;
};

// Batch counts what it adds to the overrides, the container's name and its
// own variables, against the same limit.
const OVERRIDES_RESERVE = 1024;

/**
 * The one object key a job's URL can write. Two launches of one request get
 * different keys only when its ref resolved to different commits.
 */
const artifactKey = (state: JobState & { commitHash: string }): string =>
  `${NETWORK_TAG_VALUE}/${state.backendJobName}/${state.commitHash}.json`;

/** Every attempt's run, with an hour for the queue waits: each attempt uploads with this one URL. */
const UPLOAD_URL_EXPIRY_SECONDS =
  BATCH_JOB_ATTEMPTS * JOB_TIMEOUT_SECONDS + 3600;

// The parts of a presigned URL that carry its power or name its signer, whose
// access key id resolves to the account.
const SIGNED_URL_SECRETS = [
  "X-Amz-Signature",
  "X-Amz-Security-Token",
  "X-Amz-Credential",
];

/** The forms in which a message can quote `uploadUrl`'s secrets: whole, and each secret as signed and decoded. */
const quotedSecrets = (uploadUrl: string): string[] => {
  const { searchParams } = new URL(uploadUrl);
  return [
    uploadUrl,
    ...SIGNED_URL_SECRETS.flatMap((name) => [
      new RegExp(`[?&]${name}=([^&]*)`).exec(uploadUrl)?.[1] ?? "",
      searchParams.get(name) ?? "",
    ]),
  ].filter(Boolean);
};

/**
 * `error` as an Error whose message has the whole of `uploadUrl`, the values
 * of SIGNED_URL_SECRETS as signed and decoded, and the bucket's name, which
 * holds the account id, replaced.
 */
const redacted = (error: unknown, uploadUrl?: string): Error => {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [
    ...(uploadUrl ? quotedSecrets(uploadUrl) : []),
    AWS_BATCH_OUTPUT_BUCKET,
  ]) {
    if (secret) {
      message = message.replaceAll(secret, "[redacted]");
    }
  }
  return new Error(message);
};

/**
 * A presigned PUT of `key`, signed with credentials read once for this launch,
 * so the expiry logged is the one signed: a URL dies with its credentials, and
 * a long-lived client's cached credentials can have minutes left.
 */
const signUploadUrl = async (
  state: JobState,
  key: string,
  abortSignal: AbortSignal,
): Promise<string> => {
  const resolver = new S3Client(s3Config);
  let signer: S3Client | undefined;
  try {
    const credentials = await resolver.config.credentials();
    abortSignal.throwIfAborted();
    signer = new S3Client({
      ...s3Config,
      credentials,
      // A checksum parameter in the URL would bind the empty body it was signed with.
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    const signedAt = Date.now();
    const url = await getSignedUrl(
      signer,
      new PutObjectCommand({ Bucket: AWS_BATCH_OUTPUT_BUCKET, Key: key }),
      { expiresIn: UPLOAD_URL_EXPIRY_SECONDS },
    );
    const credRemainingSec =
      credentials.expiration === undefined
        ? undefined
        : Math.floor((credentials.expiration.getTime() - signedAt) / 1000);
    const effectiveExpirySec = Math.min(
      UPLOAD_URL_EXPIRY_SECONDS,
      credRemainingSec ?? Infinity,
    );
    const line = `Signed the result upload of jobId=${state.jobId}: key=${key} urlLength=${url.length} credRemainingSec=${credRemainingSec ?? "none"} effectiveExpirySec=${effectiveExpirySec}`;
    if (effectiveExpirySec < BATCH_JOB_ATTEMPTS * JOB_TIMEOUT_SECONDS + 600) {
      logger.warn(`${line}; it may expire before the job uploads`);
    } else {
      logger.info(line);
    }
    return url;
  } finally {
    resolver.destroy();
    signer?.destroy();
  }
};

// SubmitJob takes no idempotency token, and the SDK would send again one whose
// answer was lost after Batch accepted it. So each try is one request: one
// Batch turned away unaccepted is tried again, and one that ends with no
// answer is looked for under its name, never sent again.
const SUBMIT_TRIES = 3;
const SUBMIT_RETRY_PAUSE_MS = 500;
// A job Batch has just accepted may not be listed yet: the looks come at these
// times after the failure, each request under its own deadline, so one that
// stalls leaves the later looks their turn, all within the lookup's deadline.
const LOOKUP_AT_MS = [5_000, 15_000, 30_000];
const LOOKUP_REQUEST_DEADLINE_MS = 10_000;
const LOOKUP_DEADLINE_MS = 60_000;

const THROTTLING_ERRORS = new Set([
  "ThrottlingException",
  "TooManyRequestsException",
]);
// Node raises these before any byte of the request is sent.
const UNSENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * What a failed SubmitJob shows: that Batch did not accept it, throttled or
 * never reached; that Batch refused it; or nothing about whether Batch
 * accepted it. The SDK copies an answer's `code` and error type onto the
 * error, so a name or code counts only with the status it belongs with.
 */
const submitFailure = (
  error: unknown,
): "unaccepted" | "refused" | "unknown" => {
  const { name, code, $metadata } = (error ?? {}) as {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const status = $metadata?.httpStatusCode;
  if (typeof status !== "number") {
    return typeof code === "string" && UNSENT_CODES.has(code)
      ? "unaccepted"
      : "unknown";
  }
  if (status >= 400 && status < 500) {
    return status === 429 ||
      (typeof name === "string" && THROTTLING_ERRORS.has(name))
      ? "unaccepted"
      : "refused";
  }
  return "unknown";
};

/**
 * Whether `job` is the one this launch of `state` submitted: its tags carry
 * the request and this network, and its environment the upload URL this
 * launch signed. An earlier launch of the request signed another URL, unless
 * it signed the same key in the same second: its job then compiles the same
 * request at the same commit into the same object, so its result, whichever
 * way it ends, is this request's.
 */
const submittedBy = (
  job: JobDetail,
  state: JobState,
  uploadUrl: string,
): boolean =>
  job.tags?.[TAG_JOB_ID] === state.jobId &&
  job.tags[TAG_NETWORK_ID] === NETWORK_TAG_VALUE &&
  valueOf(job.container?.environment ?? [], RESULT_UPLOAD_URL_ENV) ===
    uploadUrl;

/** The Batch job id of the job this launch submitted, if it is listed under its name now. */
const lookForSubmittedJob = async (
  state: JobState,
  uploadUrl: string,
  abortSignal: AbortSignal,
): Promise<string | undefined> => {
  const listedIds: string[] = [];
  let nextToken: string | undefined;
  do {
    const listed = await withDeadline(
      LOOKUP_REQUEST_DEADLINE_MS,
      `Batch listing of ${state.backendJobName}`,
      (requestSignal) =>
        batchClient.send(
          new ListJobsCommand({
            jobQueue: AWS_BATCH_JOB_QUEUE,
            // Jobs in every status, newest first.
            filters: [{ name: "JOB_NAME", values: [state.backendJobName] }],
            nextToken,
          }),
          { abortSignal: requestSignal },
        ),
      abortSignal,
    );
    for (const summary of listed.jobSummaryList ?? []) {
      // The filter ignores case.
      if (summary.jobId && summary.jobName === state.backendJobName) {
        listedIds.push(summary.jobId);
      }
    }
    nextToken = listed.nextToken;
  } while (nextToken);

  const ours: JobDetail[] = [];
  for (let i = 0; i < listedIds.length; i += 100) {
    const described = await withDeadline(
      LOOKUP_REQUEST_DEADLINE_MS,
      `Batch description of ${state.backendJobName}`,
      (requestSignal) =>
        batchClient.send(
          new DescribeJobsCommand({ jobs: listedIds.slice(i, i + 100) }),
          { abortSignal: requestSignal },
        ),
      abortSignal,
    );
    ours.push(
      ...(described.jobs ?? []).filter((job) =>
        submittedBy(job, state, uploadUrl),
      ),
    );
  }
  ours.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  if (ours.length > 1) {
    logger.warn(
      `Batch lists ${ours.length} jobs this launch of jobId=${state.jobId} submitted: tracking batchJobId=${ours[0].jobId}, not ${ours
        .slice(1)
        .map((job) => job.jobId)
        .join(", ")}`,
    );
  }
  return ours[0]?.jobId;
};

/**
 * A failed lookup request in words none of which comes from the answer: the
 * SDK takes an error's message, name and code from it, and a description
 * carries the upload URL.
 */
const lookupFailure = (error: unknown): string => {
  if (error instanceof DeadlinePassed) {
    return error.message;
  }
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)
    ?.$metadata?.httpStatusCode;
  return typeof status === "number" ? `HTTP ${status}` : "no answer";
};

/**
 * The Batch job id of the job this launch submitted, looked for under its
 * name at each of LOOKUP_AT_MS; undefined when none is listed by then.
 * Rejects with `signal`'s reason once it aborts.
 */
const findSubmittedJob = async (
  state: JobState,
  uploadUrl: string,
  signal: AbortSignal,
): Promise<string | undefined> => {
  const start = performance.now();
  try {
    return await withDeadline(
      LOOKUP_DEADLINE_MS,
      `Batch lookup of the job of jobId=${state.jobId}`,
      async (abortSignal) => {
        for (const at of LOOKUP_AT_MS) {
          await pause(Math.max(0, start + at - performance.now()), abortSignal);
          try {
            const found = await lookForSubmittedJob(
              state,
              uploadUrl,
              abortSignal,
            );
            if (found) {
              return found;
            }
          } catch (error) {
            if (abortSignal.aborted) {
              throw error;
            }
            logger.warn(
              `Batch lookup of the job of jobId=${state.jobId} failed (${lookupFailure(error)}); looking again`,
            );
          }
        }
        return undefined;
      },
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    logger.warn(
      `Batch lookup of the job of jobId=${state.jobId} failed (${lookupFailure(error)})`,
    );
    return undefined;
  }
};

/**
 * The Batch job id of the job `input` submits. Rejects, naming neither
 * `uploadUrl` nor the bucket, when Batch refuses it, when it is turned away
 * SUBMIT_TRIES times, or when it ends with no answer and its job is not
 * listed by the end of the lookup. Once `signal` aborts this sends no further
 * request and rejects with its reason; a request already sent is not recalled.
 */
const submitJob = async (
  state: JobState,
  input: SubmitJobCommandInput,
  uploadUrl: string,
  signal: AbortSignal,
): Promise<string> => {
  for (let tries = 1; ; tries++) {
    let failure: unknown;
    try {
      const { jobId } = await withDeadline(
        REQUEST_DEADLINE_MS,
        `Batch SubmitJob for jobId=${state.jobId}`,
        (abortSignal) =>
          submitClient.send(new SubmitJobCommand(input), { abortSignal }),
      );
      if (jobId) {
        return jobId;
      }
      failure = new Error("Batch SubmitJob returned no jobId");
    } catch (error) {
      failure = error;
    }
    const kind = submitFailure(failure);
    // The name comes from the answer too.
    const reason = redacted(
      failure instanceof Error
        ? `${failure.name}: ${failure.message}`
        : String(failure),
      uploadUrl,
    ).message;
    if (kind === "unaccepted" && tries < SUBMIT_TRIES) {
      logger.warn(
        `Batch did not accept the SubmitJob of jobId=${state.jobId} (${reason}); sending it again`,
      );
      await pause(SUBMIT_RETRY_PAUSE_MS * 2 ** (tries - 1), signal);
      continue;
    }
    if (kind !== "unknown") {
      throw new Error(
        `Batch SubmitJob for jobId=${state.jobId} failed (${reason})`,
      );
    }
    logger.warn(
      `Batch SubmitJob for jobId=${state.jobId} ended with no answer that shows whether Batch accepted it (${reason}); looking for its job rather than sending it again`,
    );
    const found = await findSubmittedJob(state, uploadUrl, signal);
    if (found) {
      logger.info(
        `Batch lists the job that the SubmitJob of jobId=${state.jobId} submitted (batchJobId=${found})`,
      );
      return found;
    }
    throw new Error(
      `Batch SubmitJob for jobId=${state.jobId} failed (${reason}), and no job it submitted was listed within ${(LOOKUP_AT_MS.at(-1) ?? 0) / 1000} s`,
    );
  }
};

const launch = async (
  state: JobState,
  compileScript: string,
  signal: AbortSignal,
): Promise<void> => {
  signal.throwIfAborted();
  const { commitHash } = state;
  if (commitHash === undefined) {
    throw new Error(`jobId=${state.jobId} has no pinned commit`);
  }
  const jobDefinitionArn = await ensureJobDefinition(
    state.compilerImage,
    signal,
  );
  signal.throwIfAborted();
  const uploadUrl = await withDeadline(
    REQUEST_DEADLINE_MS,
    `Result upload signing for jobId=${state.jobId}`,
    (abortSignal) =>
      signUploadUrl(state, artifactKey({ ...state, commitHash }), abortSignal),
    signal,
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    throw redacted(error);
  });

  const containerOverrides = {
    // Batch `command` is the container's CMD, run by the compiler image's
    // ENTRYPOINT (`/bin/sh -c`), so it carries only the script.
    command: [buildBatchCommand(compileScript)],
    environment: [
      { name: "NARGO_HOME", value: "/root/nargo" },
      { name: "GIT_URL", value: state.githubUrl },
      { name: "AZTEC_VERSION", value: state.aztecVersion },
      { name: GIT_COMMIT_ENV, value: commitHash },
      ...(state.subPath ? [{ name: SUB_PATH_ENV, value: state.subPath }] : []),
      { name: RESULT_UPLOAD_URL_ENV, value: uploadUrl },
    ],
  };
  const overridesLength = JSON.stringify(containerOverrides).length;
  if (overridesLength > BATCH_OVERRIDES_LIMIT - OVERRIDES_RESERVE) {
    throw new Error(
      `The container overrides of jobId=${state.jobId} are ${overridesLength} characters, over ${BATCH_OVERRIDES_LIMIT - OVERRIDES_RESERVE}`,
    );
  }
  signal.throwIfAborted();

  const batchJobId = await submitJob(
    state,
    {
      jobName: state.backendJobName,
      jobQueue: AWS_BATCH_JOB_QUEUE,
      jobDefinition: jobDefinitionArn,
      // On the job, not the definition: a revision already registered for
      // the image is reused as it is.
      retryStrategy: RETRY_STRATEGY,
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
      containerOverrides,
    },
    uploadUrl,
    signal,
  );
  jobHandles.set(state.jobId, { batchJobId });
  logger.info(
    `Submitted Batch job: ${state.backendJobName} (batchJobId=${batchJobId}, overrides ${overridesLength} characters)`,
  );
};

/**
 * `body`, which must end at `length` bytes: it keeps at most `length`, refuses
 * at the first chunk past it, and destroys the body on refusal or abort.
 */
const readBody = async (
  body: Readable,
  length: number,
  abortSignal: AbortSignal,
): Promise<Buffer> => {
  const destroy = () => body.destroy();
  abortSignal.addEventListener("abort", destroy);
  try {
    abortSignal.throwIfAborted();
    const chunks: Buffer[] = [];
    let read = 0;
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        read += chunk.length;
        if (read > length) {
          break;
        }
        chunks.push(chunk);
      }
    } catch (error) {
      abortSignal.throwIfAborted();
      // Its message can name the bucket's host.
      throw new Error(
        `The artifact object's body failed: ${(error as Error).name}`,
      );
    }
    abortSignal.throwIfAborted();
    if (read > length) {
      throw new Error(
        `The artifact object holds more than its ${length} bytes`,
      );
    }
    if (read !== length) {
      throw new Error(
        `The artifact object ended at ${read} of its ${length} bytes`,
      );
    }
    return Buffer.concat(chunks, read);
  } finally {
    abortSignal.removeEventListener("abort", destroy);
    destroy();
  }
};

const isMissingOrForbidden = (error: unknown): boolean => {
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)
    ?.$metadata?.httpStatusCode;
  return status === 404 || status === 403;
};

const fetchArtifact = async (
  state: JobState,
  signal: AbortSignal,
): Promise<Buffer> => {
  const { commitHash } = state;
  if (commitHash === undefined) {
    throw new JobOutputMissing(`jobId=${state.jobId} has no pinned commit`);
  }
  const key = artifactKey({ ...state, commitHash });
  return withDeadline(
    REQUEST_DEADLINE_MS,
    `Artifact read for jobId=${state.jobId}`,
    async (abortSignal) => {
      let object;
      try {
        object = await s3Client.send(
          new GetObjectCommand({ Bucket: AWS_BATCH_OUTPUT_BUCKET, Key: key }),
          { abortSignal },
        );
      } catch (error) {
        // Without s3:ListBucket a missing key answers 403 too.
        if (isMissingOrForbidden(error)) {
          throw new JobOutputMissing(
            `The artifact object ${key} is missing or not readable`,
          );
        }
        // Its message can name the bucket's host, which holds the account id.
        throw new Error(
          `The artifact read of ${key} failed: ${(error as Error).name}`,
        );
      }
      const body = object.Body as Readable | undefined;
      // The body gets a listener before any destroy, so a late error is not unhandled.
      body?.on("error", () => undefined);
      const length = object.ContentLength;
      if (
        body === undefined ||
        length === undefined ||
        !Number.isSafeInteger(length) ||
        length < 0
      ) {
        body?.destroy();
        throw new Error(`The artifact object ${key} has no stated length`);
      }
      if (length > MAX_JOB_OUTPUT_BYTES) {
        body.destroy();
        throw new JobOutputTooLarge(
          `The artifact object ${key} is ${length} bytes, over ${MAX_JOB_OUTPUT_BYTES}`,
        );
      }
      return readBody(body, length, abortSignal);
    },
    signal,
  );
};

/**
 * Updates `handle` from `job`'s description. Overlapping polls can see their
 * descriptions land out of order, so one showing the job less far along than
 * the last recorded is dropped. A field the description omits keeps its
 * earlier value only from a description listing as many attempts: one
 * attempt's log stream or exit code never stands for another's.
 */
const recordJob = (handle: BatchJobHandle, job: JobDetail): void => {
  // The job's own reason, never an attempt's: a cancellation is the job's. A
  // failure is final, so even a description dropped below as behind holds it.
  if (job.status === "FAILED") {
    handle.queueCancel =
      parseQueueCancelReason(job.statusReason) ?? handle.queueCancel;
  }
  const attempts = job.attempts ?? [];
  const finished = job.status === "SUCCEEDED" || job.status === "FAILED";
  if (
    attempts.length < (handle.attempts ?? 0) ||
    (handle.finished === true && !finished)
  ) {
    return;
  }
  if (handle.attempts !== attempts.length) {
    handle.attempts = attempts.length;
    handle.logStreamName = undefined;
    handle.statusReason = undefined;
    handle.attemptStatusReason = undefined;
    handle.containerReason = undefined;
    handle.exitCode = undefined;
  }
  handle.finished = finished;
  const lastAttempt = attempts.at(-1);
  // A retried job's own container fields can still hold an earlier attempt's
  // log stream or exit code, so only its last attempt's record is read.
  const containers =
    attempts.length > 1
      ? [lastAttempt?.container]
      : [job.container, lastAttempt?.container];
  handle.logStreamName =
    containers.find((container) => container?.logStreamName)?.logStreamName ??
    handle.logStreamName;
  handle.containerReason =
    containers.find((container) => container?.reason)?.reason ??
    handle.containerReason;
  handle.exitCode =
    containers.find((container) => container?.exitCode !== undefined)
      ?.exitCode ?? handle.exitCode;
  handle.statusReason = job.statusReason ?? handle.statusReason;
  handle.attemptStatusReason =
    lastAttempt?.statusReason ?? handle.attemptStatusReason;
  handle.platformStopped = stoppedByPlatform(
    [handle.attemptStatusReason, handle.statusReason],
    handle.exitCode,
    handle.containerReason,
  );
};

const describeJob = async (
  state: JobState,
  abortSignal: AbortSignal,
  client = batchClient,
): Promise<{ handle: BatchJobHandle; job?: JobDetail } | undefined> => {
  const handle = jobHandles.get(state.jobId);
  if (!handle) {
    return undefined;
  }

  const described = await client.send(
    new DescribeJobsCommand({ jobs: [handle.batchJobId] }),
    { abortSignal },
  );
  const job = described.jobs?.[0];
  if (job) {
    recordJob(handle, job);
  }
  return { handle, job };
};

// Each overdue job is asked for at most once per CANCEL_PACE_MS. After a call
// fails none is made for CANCEL_PAUSE_MS, so a missing permission costs one
// request and one warning per pause.
const CANCEL_PACE_MS = 60_000;
const CANCEL_PAUSE_MS = 5 * 60_000;

/**
 * When, on the monotonic clock, each job's latest status read found it
 * waiting past JOB_QUEUE_TIMEOUT_SECONDS. Any other read removes its entry,
 * and one older than CANCEL_PACE_MS is stale: a job no longer polled is never
 * picked.
 */
const overdueSeenAt = new Map<string, number>();
let cancelling = false;
let cancelsPausedUntil = -Infinity;

/** The jobs a status read found overdue within the last CANCEL_PACE_MS. */
const overdueJobs = (now: number): string[] => {
  for (const [jobId, seenAt] of overdueSeenAt) {
    if (now - seenAt >= CANCEL_PACE_MS) {
      overdueSeenAt.delete(jobId);
    }
  }
  return Array.from(overdueSeenAt.keys());
};

/**
 * Asks Batch to cancel the overdue job it asked least recently, one never
 * asked first, unless a call is under way or paused. CancelJob, never
 * TerminateJob: a job that has started is left to run. Never rejects; the
 * outcome is read at the job's next poll.
 */
const cancelOverdueJob = async (): Promise<void> => {
  const now = performance.now();
  if (cancelling || now < cancelsPausedUntil) {
    return;
  }
  let next: { jobId: string; handle: BatchJobHandle } | undefined;
  let nextSentAt = Infinity;
  for (const jobId of overdueJobs(now)) {
    const handle = jobHandles.get(jobId);
    const sentAt = handle?.cancelSentAt ?? -Infinity;
    if (handle && now - sentAt >= CANCEL_PACE_MS && sentAt < nextSentAt) {
      next = { jobId, handle };
      nextSentAt = sentAt;
    }
  }
  if (!next) {
    return;
  }
  const { jobId, handle } = next;
  cancelling = true;
  handle.cancelSentAt = now;
  try {
    await withDeadline(
      REQUEST_DEADLINE_MS,
      `Batch cancellation of jobId=${jobId}`,
      (abortSignal) =>
        cancelClient.send(
          new CancelJobCommand({
            jobId: handle.batchJobId,
            reason: queueCancelReason(JOB_QUEUE_TIMEOUT_SECONDS, new Date()),
          }),
          { abortSignal },
        ),
    );
    logger.info(
      `Asked Batch to cancel jobId=${jobId} (batchJobId=${handle.batchJobId}), waiting to run for ${JOB_QUEUE_TIMEOUT_SECONDS} s or more`,
    );
  } catch (e) {
    cancelsPausedUntil = performance.now() + CANCEL_PAUSE_MS;
    logger.warn(
      `Batch did not cancel jobId=${jobId} (${(e as Error).name}: ${(e as Error).message}); the orchestrator's role must allow batch:CancelJob. Jobs waiting to run for ${JOB_QUEUE_TIMEOUT_SECONDS} s or more: ${overdueJobs(performance.now()).join(", ")}. No job is cancelled for the next ${CANCEL_PAUSE_MS / 60_000} minutes`,
    );
  } finally {
    cancelling = false;
  }
};

const checkStatus = async (state: JobState): Promise<CheckedJobStatus> => {
  let described: Awaited<ReturnType<typeof describeJob>>;
  try {
    described = await withDeadline(
      REQUEST_DEADLINE_MS,
      `Batch status read for jobId=${state.jobId}`,
      (abortSignal) => describeJob(state, abortSignal, pollClient),
    );
  } catch (e) {
    overdueSeenAt.delete(state.jobId);
    // Past the SDK's own retries, a throttled, refused or timed-out read still
    // says nothing about the job.
    logger.warn(
      `Batch status read for jobId=${state.jobId} failed (${(e as Error).name}: ${(e as Error).message}); asking again at the next poll`,
    );
    return "unknown";
  }
  if (!described) {
    logger.error(`No Batch job handle for jobId=${state.jobId}`);
    return "gone";
  }
  const { job } = described;
  if (
    job?.status !== undefined &&
    WAITING_TO_RUN.includes(job.status) &&
    secondsWaitingToRun(job, Date.now(), state.createdAt.getTime()) >=
      JOB_QUEUE_TIMEOUT_SECONDS
  ) {
    overdueSeenAt.set(state.jobId, performance.now());
    await cancelOverdueJob();
  } else {
    overdueSeenAt.delete(state.jobId);
  }
  switch (job?.status) {
    case undefined:
      // As just after its submission, or long after it ended.
      logger.warn(
        `Batch did not describe jobId=${state.jobId} (batchJobId=${described.handle.batchJobId}); asking again at the next poll`,
      );
      return "unknown";
    case "SUCCEEDED":
      return "succeeded";
    case "FAILED":
      return "failed";
    default:
      return "running";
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

const ranOutOfMemory = (handle?: BatchJobHandle): boolean =>
  handle?.containerReason?.startsWith(OUT_OF_MEMORY_REASON) === true;

/** The job's status reason and its last attempt's, each once: either can be the one Batch filled in. */
const statusReasonsOf = (handle?: BatchJobHandle): string[] => [
  ...new Set(
    [handle?.statusReason, handle?.attemptStatusReason].filter(
      (reason): reason is string => Boolean(reason),
    ),
  ),
];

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
    // The status a poll already read, so an upload failure or a platform stop
    // keeps its stage and a memory kill its explanation.
    const handle = jobHandles.get(state.jobId);
    if (handle?.queueCancel) {
      return { waitedToRunSeconds: handle.queueCancel.seconds };
    }
    return {
      exitCode: handle?.exitCode,
      outOfMemory: ranOutOfMemory(handle),
      platformStopped: handle?.platformStopped,
    };
  }
};

const readJobLogs = async (
  state: JobState,
  abortSignal: AbortSignal,
): Promise<JobLogs> => {
  const described = await describeJob(state, abortSignal);
  const handle = described?.handle;
  const status: JobLogs = {
    diagnostics:
      [
        ...statusReasonsOf(handle),
        handle?.containerReason,
        handle?.exitCode !== undefined
          ? `exitCode=${handle.exitCode}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n") || undefined,
    outOfMemory: ranOutOfMemory(handle),
    exitCode: handle?.exitCode,
    platformStopped: handle?.platformStopped,
  };
  // A cancellation and a platform stop are published with fixed text, so their
  // logs go unread.
  if (handle?.queueCancel) {
    return {
      diagnostics: status.diagnostics,
      waitedToRunSeconds: handle.queueCancel.seconds,
    };
  }
  if (!handle?.logStreamName || handle.platformStopped) {
    return status;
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

  return { compileLog: fullLog.trim() || undefined, ...status };
};

const queueCancelFailure = ({ seconds }: QueueCancel): string =>
  `cancelled after waiting ${seconds} s to run`;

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
    // Before the timeout test, which an earlier attempt's reason can pass.
    if (handle.queueCancel) {
      return queueCancelFailure(handle.queueCancel);
    }

    const reason = [...statusReasonsOf(handle), handle.containerReason]
      .filter(Boolean)
      .join(": ");

    if (/timed? ?out|deadline|duration exceeded/i.test(reason)) {
      return "timeout";
    }
    return reason || "unknown failure";
  } catch {
    const queueCancel = jobHandles.get(state.jobId)?.queueCancel;
    return queueCancel
      ? queueCancelFailure(queueCancel)
      : "unable to read job status";
  }
};

type JobDates = Pick<
  JobDetail,
  "status" | "statusReason" | "stoppedAt" | "createdAt"
>;

/**
 * When the job ended. A job that failed before it ran has no stop time; one
 * this service cancelled can have none, or an earlier attempt's, so it ended
 * when the cancellation was asked for, or later.
 */
const finishedAtOf = (job: JobDates): number => {
  const queueCancel =
    job.status === "FAILED"
      ? parseQueueCancelReason(job.statusReason)
      : undefined;
  return queueCancel
    ? Math.max(job.stoppedAt ?? 0, queueCancel.requestedAt.getTime())
    : (job.stoppedAt ?? job.createdAt ?? 0);
};

/**
 * How long before a recovery window a failed job may have been submitted and
 * still have been cancelled within it: the longest wait, every attempt's run,
 * and a margin. A listing need not give the cancellation's reason.
 */
const CANCELLED_SUBMISSION_LOOKBACK_MS =
  (JOB_QUEUE_TIMEOUT_SECONDS + BATCH_JOB_ATTEMPTS * JOB_TIMEOUT_SECONDS + 600) *
  1000;

/**
 * Whether a failed job listed as `summary` before `since` may be one this
 * service cancelled at or after it: its listing carries the cancellation's
 * reason, or it was submitted recently enough. Its description decides.
 */
const mayBeCancelledSince = (summary: JobDates, since: number): boolean =>
  summary.status === "FAILED" &&
  (parseQueueCancelReason(summary.statusReason) !== undefined ||
    (summary.createdAt ?? 0) >= since - CANCELLED_SUBMISSION_LOOKBACK_MS);

/**
 * Statuses in the order a job passes through them, so a job that moves on
 * between two listings is in a later one. A retry takes a job from RUNNING back
 * to RUNNABLE, so those listings repeat for each attempt.
 */
const RECOVERY_LISTING_ORDER: JobStatus[] = [
  "SUBMITTED",
  "PENDING",
  ...Array.from({ length: BATCH_JOB_ATTEMPTS }, (): JobStatus[] => [
    "RUNNABLE",
    "STARTING",
    "RUNNING",
  ]).flat(),
  ...FINISHED_JOB_STATUSES,
];

const recoverActiveJobsFromBatch = async (
  finishedSince: Date,
): Promise<JobState[]> => {
  logger.info("Recovering active compile jobs from AWS Batch...");
  const recoveredJobs: JobState[] = [];

  // Any read that fails rejects the whole recovery: a status, page or
  // description left unread would leave its jobs untracked.
  const listedIds = new Set<string>();
  // Finished before the window by their listing, described only to see whether
  // this service cancelled them within it.
  const possiblyCancelledIds = new Set<string>();
  for (const jobStatus of RECOVERY_LISTING_ORDER) {
    let nextToken: string | undefined;
    do {
      const listed = await withDeadline(
        REQUEST_DEADLINE_MS,
        `Batch ${jobStatus} job listing`,
        (abortSignal) =>
          pollClient.send(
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
          (summary.stoppedAt ?? summary.createdAt ?? 0) <
            finishedSince.getTime()
        ) {
          if (
            mayBeCancelledSince(
              { ...summary, status: jobStatus },
              finishedSince.getTime(),
            )
          ) {
            possiblyCancelledIds.add(summary.jobId);
          }
          continue;
        }
        listedIds.add(summary.jobId);
      }
      nextToken = listed.nextToken;
    } while (nextToken);
  }

  const ids = Array.from(new Set([...listedIds, ...possiblyCancelledIds]));
  for (let i = 0; i < ids.length; i += 100) {
    const described = await withDeadline(
      REQUEST_DEADLINE_MS,
      "Batch recovery job description",
      (abortSignal) =>
        pollClient.send(
          new DescribeJobsCommand({ jobs: ids.slice(i, i + 100) }),
          { abortSignal },
        ),
    );
    for (const job of described.jobs ?? []) {
      const tags = job.tags ?? {};
      const jobId = tags[TAG_JOB_ID];
      if (!jobId || tags[TAG_NETWORK_ID] !== NETWORK_TAG_VALUE || !job.jobId) {
        continue;
      }
      const finished = job.status === "SUCCEEDED" || job.status === "FAILED";
      if (
        !listedIds.has(job.jobId) &&
        finishedAtOf(job) < finishedSince.getTime()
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
        // Described after it was listed, so it may have finished since.
        finished: finished
          ? {
              status: job.status === "SUCCEEDED" ? "succeeded" : "failed",
              at: new Date(finishedAtOf(job)),
            }
          : undefined,
      };
      const handle: BatchJobHandle = { batchJobId: job.jobId };
      recordJob(handle, job);
      jobHandles.set(jobId, handle);
      recoveredJobs.push(state);
      logger.info(
        `Recovered active Batch job: ${state.backendJobName} (jobId=${jobId})`,
      );
    }
  }

  logger.info(`Recovery complete. ${recoveredJobs.length} active jobs found.`);
  return recoveredJobs;
};

export const createAwsBatchBackend = (
  options: {
    /** Merged into every S3 client's configuration: a region, credentials or a request handler. */
    s3ClientConfig?: S3ClientConfig;
    /**
     * Given to each Batch client in place of the default configuration. No
     * retry strategy: an instance would give the clients one quota again.
     */
    batchClientConfig?: Pick<
      BatchClientConfig,
      "region" | "credentials" | "maxAttempts" | "retryMode" | "requestHandler"
    >;
  } = {},
): CompileBackend => ({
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
    if (!AWS_BATCH_OUTPUT_BUCKET) {
      return Promise.reject(
        new Error(
          "AWS_BATCH_OUTPUT_BUCKET is required for the aws-batch backend",
        ),
      );
    }
    const requestHandler = { connectionTimeout: CONNECTION_TIMEOUT_MS };
    const given = options.batchClientConfig;
    // Field by field, so nothing else a wider value holds reaches the clients.
    const batchConfig = (): BatchClientConfig =>
      given
        ? {
            region: given.region,
            credentials: given.credentials,
            maxAttempts: given.maxAttempts,
            retryMode: given.retryMode,
            requestHandler: given.requestHandler ?? requestHandler,
          }
        : { requestHandler };
    batchClient = new BatchClient(batchConfig());
    pollClient = new BatchClient(batchConfig());
    // One request per call: a cancellation that fails is asked again at a
    // later poll.
    cancelClient = new BatchClient({ ...batchConfig(), maxAttempts: 1 });
    submitClient = new BatchClient({ ...batchConfig(), maxAttempts: 1 });
    logsClient = new CloudWatchLogsClient({ requestHandler });
    s3Config = options.s3ClientConfig ?? {};
    s3Client = new S3Client({ requestHandler, ...s3Config });
    logger.info("AWS Batch client initialized");
    return Promise.resolve();
  },
  launch,
  checkStatus,
  fetchArtifact,
  readLogs,
  getFailureReason,
  recoverActiveJobs: recoverActiveJobsFromBatch,
  getConfigStr: () =>
    `AWS_BATCH_JOB_QUEUE=${AWS_BATCH_JOB_QUEUE} MAX_CONCURRENT=${MAX_CONCURRENT_JOBS} LOG_GROUP=${AWS_BATCH_LOG_GROUP} QUEUE_TIMEOUT=${JOB_QUEUE_TIMEOUT_SECONDS}s`,
});
