import { l2NetworkIdSchema, type L2NetworkId } from "@chicmoz-pkg/types";
import { z } from "zod";

export const L2_NETWORK_ID: L2NetworkId = l2NetworkIdSchema.parse(
  process.env.L2_NETWORK_ID,
);

export const COMPILER_IMAGE = z
  .string()
  .default("contract-compiler:6.0.0")
  .parse(process.env.COMPILER_IMAGE);

// COMPILER_IMAGE is the image repository/base reference. The orchestrator
// replaces or appends the tag dynamically from the Nargo.toml aztec dependency.

export const K8S_NAMESPACE = z
  .string()
  .default("chicmoz")
  .parse(process.env.K8S_NAMESPACE);

export const MAX_CONCURRENT_JOBS = z.coerce
  .number()
  .default(3)
  .parse(process.env.MAX_CONCURRENT_JOBS);

export const JOB_TIMEOUT_SECONDS = z.coerce
  .number()
  .default(300)
  .parse(process.env.JOB_TIMEOUT_SECONDS);

// A Kubernetes job's result is read from its pod's log, read again and taken
// back by restart recovery until 40 minutes after the job finished: keep the
// Job longer, or its result is lost when its first read or publication fails.
export const JOB_TTL_AFTER_FINISHED_SECONDS = z.coerce
  .number()
  .default(45 * 60)
  .parse(process.env.JOB_TTL_AFTER_FINISHED_SECONDS);

// How long, in all, a Batch job may wait to run before the orchestrator
// cancels it. Empty means the default.
export const JOB_QUEUE_TIMEOUT_SECONDS = z.coerce
  .number()
  .int()
  .positive()
  .default(1800)
  .parse(
    process.env.JOB_QUEUE_TIMEOUT_SECONDS === ""
      ? undefined
      : process.env.JOB_QUEUE_TIMEOUT_SECONDS,
  );

export const JOB_POLL_INTERVAL_MS = z.coerce
  .number()
  .default(5000)
  .parse(process.env.JOB_POLL_INTERVAL_MS);

export const JOB_CPU_REQUEST = z
  .string()
  .default("500m")
  .parse(process.env.JOB_CPU_REQUEST);

export const JOB_CPU_LIMIT = z
  .string()
  .default("2")
  .parse(process.env.JOB_CPU_LIMIT);

export const JOB_MEMORY_REQUEST = z
  .string()
  .default("2Gi")
  .parse(process.env.JOB_MEMORY_REQUEST);

export const JOB_MEMORY_LIMIT = z
  .string()
  .default("4Gi")
  .parse(process.env.JOB_MEMORY_LIMIT);

export const EMPTYDIR_SIZE_LIMIT = z
  .string()
  .default("1Gi")
  .parse(process.env.EMPTYDIR_SIZE_LIMIT);

export const READER_POD_IMAGE = z
  .string()
  .default("alpine:3.19")
  .parse(process.env.READER_POD_IMAGE);

export const IMAGE_PULL_SECRET = z
  .string()
  .optional()
  .parse(process.env.IMAGE_PULL_SECRET);

// --- Execution backend selection ---

export const EXECUTION_BACKEND = z
  .enum(["k8s", "aws-batch"])
  .default("k8s")
  .parse(process.env.EXECUTION_BACKEND);

// AWS Batch backend configuration (required when EXECUTION_BACKEND=aws-batch).
// Network placement (subnets, security groups) comes from the Batch compute
// environment, not from here.
export const AWS_BATCH_JOB_QUEUE = z
  .string()
  .default("")
  .parse(process.env.AWS_BATCH_JOB_QUEUE);

export const AWS_BATCH_JOB_DEF_PREFIX = z
  .string()
  .default("chicmoz-compiler")
  .parse(process.env.AWS_BATCH_JOB_DEF_PREFIX);

export const AWS_BATCH_EXECUTION_ROLE_ARN = z
  .string()
  .default("")
  .parse(process.env.AWS_BATCH_EXECUTION_ROLE_ARN);

export const AWS_BATCH_LOG_GROUP = z
  .string()
  .default("/chicmoz/compiler")
  .parse(process.env.AWS_BATCH_LOG_GROUP);

// Where Batch jobs upload their artifact, each through a presigned URL for its
// own key. Never logged: the name holds the account id.
export const AWS_BATCH_OUTPUT_BUCKET = z
  .string()
  .default("")
  .parse(process.env.AWS_BATCH_OUTPUT_BUCKET);

export const SERVICE_NAME = "compiler-orchestrator";

export const getConfigStr = () => `COMPILER ORCHESTRATOR
L2_NETWORK_ID:                ${L2_NETWORK_ID}
COMPILER_IMAGE:               ${COMPILER_IMAGE}
K8S_NAMESPACE:                ${K8S_NAMESPACE}\nEXECUTION_BACKEND:            ${EXECUTION_BACKEND}\nAWS_BATCH_JOB_QUEUE:          ${AWS_BATCH_JOB_QUEUE || "(unset)"}\nAWS_BATCH_OUTPUT_BUCKET:      ${AWS_BATCH_OUTPUT_BUCKET ? "(set)" : "(unset)"}
MAX_CONCURRENT_JOBS:          ${MAX_CONCURRENT_JOBS}
JOB_TIMEOUT_SECONDS:          ${JOB_TIMEOUT_SECONDS}
JOB_QUEUE_TIMEOUT_SECONDS:    ${JOB_QUEUE_TIMEOUT_SECONDS}
JOB_POLL_INTERVAL_MS:         ${JOB_POLL_INTERVAL_MS}
JOB_CPU_REQUEST:              ${JOB_CPU_REQUEST}
JOB_CPU_LIMIT:                ${JOB_CPU_LIMIT}
JOB_MEMORY_REQUEST:           ${JOB_MEMORY_REQUEST}
JOB_MEMORY_LIMIT:             ${JOB_MEMORY_LIMIT}
EMPTYDIR_SIZE_LIMIT:          ${EMPTYDIR_SIZE_LIMIT}
IMAGE_PULL_SECRET:            ${IMAGE_PULL_SECRET ?? "(none)"}`;
