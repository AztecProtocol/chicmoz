import * as k8s from "@kubernetes/client-node";
import { logger } from "../../../logger.js";
import {
  COMPILER_IMAGE,
  EMPTYDIR_SIZE_LIMIT,
  IMAGE_PULL_SECRET,
  JOB_CPU_LIMIT,
  JOB_CPU_REQUEST,
  JOB_MEMORY_LIMIT,
  JOB_MEMORY_REQUEST,
  JOB_TIMEOUT_SECONDS,
  JOB_TTL_AFTER_FINISHED_SECONDS,
  K8S_NAMESPACE,
  L2_NETWORK_ID,
  MAX_CONCURRENT_JOBS,
  READER_POD_IMAGE,
} from "../../../environment.js";
import {
  type CheckedJobStatus,
  type CompileBackend,
  GIT_COMMIT_ENV,
  type JobLogs,
  type JobState,
  MAX_JOB_LOG_BYTES,
  SUB_PATH_ENV,
  valueOf,
} from "../backend.js";
import { JobOutputMissing, JobOutputTooLarge } from "../job-output.js";
import { jobName } from "../naming.js";
import {
  LOG_READ_DEADLINE_MS,
  REQUEST_DEADLINE_MS,
  withDeadline,
} from "./deadline.js";
import {
  READER_NONCE_ENV,
  buildReaderScript,
  parseArtifactLog,
} from "./k8s-output.js";

let batchApi: k8s.BatchV1Api;
let coreApi: k8s.CoreV1Api;

const initK8sClient = () => {
  const kc = new k8s.KubeConfig();
  kc.loadFromDefault();
  batchApi = kc.makeApiClient(k8s.BatchV1Api);
  coreApi = kc.makeApiClient(k8s.CoreV1Api);
};

const LABEL_APP = "source-compiler";
const LABEL_JOB_ID = "chicmoz-job-id";
const LABEL_NETWORK_ID = "chicmoz-l2-network";
const ANNOTATION_CONTRACT_CLASS_ID = "chicmoz/contract-class-id";
const ANNOTATION_VERSION = "chicmoz/version";
const ANNOTATION_GITHUB_URL = "chicmoz/github-url";
const ANNOTATION_AZTEC_VERSION = "chicmoz/aztec-version";
const ANNOTATION_COMPILER_IMAGE = "chicmoz/compiler-image";
const NETWORK_LABEL_VALUE = L2_NETWORK_ID.toLowerCase();

const createCompileJob = async (
  state: JobState,
  compileScript: string,
  signal: AbortSignal,
): Promise<void> => {
  signal.throwIfAborted();
  logger.info(
    `Creating compile job: jobId=${state.jobId} backendJobName=${state.backendJobName} contractClassId=${state.contractClassId} version=${state.version} githubUrl=${state.githubUrl} gitRef=${state.gitRef ?? "(default branch)"} subPath=${state.subPath ?? "(repo root)"} aztecVersion=${state.aztecVersion} compilerImage=${state.compilerImage} readerImage=${READER_POD_IMAGE} namespace=${K8S_NAMESPACE}`,
  );

  const job: k8s.V1Job = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: state.backendJobName,
      namespace: K8S_NAMESPACE,
      labels: {
        app: LABEL_APP,
        [LABEL_JOB_ID]: state.jobId,
        [LABEL_NETWORK_ID]: NETWORK_LABEL_VALUE,
      },
      annotations: {
        [ANNOTATION_CONTRACT_CLASS_ID]: state.contractClassId,
        [ANNOTATION_VERSION]: String(state.version),
        [ANNOTATION_GITHUB_URL]: state.githubUrl,
        [ANNOTATION_AZTEC_VERSION]: state.aztecVersion,
        [ANNOTATION_COMPILER_IMAGE]: state.compilerImage,
      },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: JOB_TIMEOUT_SECONDS,
      ttlSecondsAfterFinished: JOB_TTL_AFTER_FINISHED_SECONDS,
      template: {
        metadata: {
          labels: {
            app: LABEL_APP,
            [LABEL_JOB_ID]: state.jobId,
            [LABEL_NETWORK_ID]: NETWORK_LABEL_VALUE,
          },
        },
        spec: {
          ...(IMAGE_PULL_SECRET
            ? { imagePullSecrets: [{ name: IMAGE_PULL_SECRET }] }
            : {}),
          restartPolicy: "Never",
          automountServiceAccountToken: false,
          initContainers: [
            {
              name: "compiler",
              image: state.compilerImage,
              command: ["/bin/sh", "-c"],
              args: [compileScript],
              env: [
                {
                  name: "NARGO_HOME",
                  value: "/root/nargo",
                },
                {
                  name: "GIT_URL",
                  value: state.githubUrl,
                },
                {
                  name: "AZTEC_VERSION",
                  value: state.aztecVersion,
                },
                ...(state.commitHash
                  ? [{ name: GIT_COMMIT_ENV, value: state.commitHash }]
                  : []),
                ...(state.subPath
                  ? [{ name: SUB_PATH_ENV, value: state.subPath }]
                  : []),
              ],
              volumeMounts: [
                {
                  name: "output",
                  mountPath: "/output",
                },
              ],
              resources: {
                requests: {
                  cpu: JOB_CPU_REQUEST,
                  memory: JOB_MEMORY_REQUEST,
                },
                limits: {
                  cpu: JOB_CPU_LIMIT,
                  memory: JOB_MEMORY_LIMIT,
                },
              },
            },
          ],
          containers: [
            {
              name: "reader",
              image: READER_POD_IMAGE,
              command: ["/bin/sh", "-c"],
              args: [buildReaderScript()],
              // The reader's alone: the compiler init container never gets it.
              env: state.readerNonce
                ? [{ name: READER_NONCE_ENV, value: state.readerNonce }]
                : [],
              volumeMounts: [
                {
                  name: "output",
                  mountPath: "/output",
                  readOnly: true,
                },
              ],
            },
          ],
          volumes: [
            {
              name: "output",
              emptyDir: {
                sizeLimit: EMPTYDIR_SIZE_LIMIT,
              },
            },
          ],
        },
      },
    },
  };

  await createJob(state, job, signal);
  logger.info(`Created K8s Job: ${state.backendJobName}`);
};

// A create whose answer is lost is sent once more.
const CREATE_TRIES = 2;

/** Whether `error` is an answer that refuses the request, rather than one that does not say whether it was carried out. */
const isRefusal = (error: unknown): boolean => {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "number" && code >= 400 && code < 500 && code !== 429;
};

/**
 * Takes the Job already under `state`'s name as this launch's, or rejects
 * when another launch created it: only this one has its reader nonce.
 */
const claimExistingJob = async (state: JobState): Promise<void> => {
  const existing = await withDeadline(
    REQUEST_DEADLINE_MS,
    `Kubernetes Job read for jobId=${state.jobId}`,
    () =>
      batchApi.readNamespacedJob({
        name: state.backendJobName,
        namespace: K8S_NAMESPACE,
      }),
  );
  const labels = existing.metadata?.labels ?? {};
  const readerEnv =
    existing.spec?.template.spec?.containers.find(
      ({ name }) => name === "reader",
    )?.env ?? [];
  if (
    existing.metadata?.name !== state.backendJobName ||
    labels[LABEL_JOB_ID] !== state.jobId ||
    labels[LABEL_NETWORK_ID] !== NETWORK_LABEL_VALUE ||
    state.readerNonce === undefined ||
    valueOf(readerEnv, READER_NONCE_ENV) !== state.readerNonce
  ) {
    throw new Error(
      `Kubernetes holds a Job named ${state.backendJobName} that this launch of jobId=${state.jobId} did not create`,
    );
  }
  logger.info(
    `Kubernetes holds the Job this launch of jobId=${state.jobId} created; the answer to its create was lost`,
  );
};

/**
 * Creates `job`, sending the create once more when it fails without an answer
 * that refuses it: the API server keeps one Job per name, so a second create
 * cannot make a second Job, and a Job already under the name counts as created
 * when it is this launch's. The client takes no signal, so a create past its
 * deadline is abandoned, not stopped, and may still be carried out. Once
 * `signal` aborts this sends no further create.
 */
const createJob = async (
  state: JobState,
  job: k8s.V1Job,
  signal: AbortSignal,
): Promise<void> => {
  for (let tries = 1; ; tries++) {
    try {
      const created = await withDeadline(
        REQUEST_DEADLINE_MS,
        `Kubernetes Job creation for jobId=${state.jobId}`,
        () =>
          batchApi.createNamespacedJob({
            namespace: K8S_NAMESPACE,
            body: job,
          }),
      );
      // The client decodes a 200 that is not the Job, such as `{}` or a text
      // page from something in front of the API server, without complaint.
      if (created?.metadata?.name !== state.backendJobName) {
        throw new Error(`The answer is not the Job ${state.backendJobName}`);
      }
      return;
    } catch (error) {
      if (isJobAnswer(error, state.backendJobName, 409, "AlreadyExists")) {
        await claimExistingJob(state);
        return;
      }
      if (tries >= CREATE_TRIES || isRefusal(error)) {
        throw error;
      }
      signal.throwIfAborted();
      logger.warn(
        `Kubernetes Job creation for jobId=${state.jobId} ended with no answer that refuses it (${describeError(error)}); creating it once more`,
      );
    }
  }
};

/** The listing found no pod for a job: a finished job's goes with its Job, which its TTL deletes. */
class NoJobPod extends Error {}

/** The job's pod: its name, and its status as the listing returned it. */
const getJobPod = async (
  state: JobState,
): Promise<{ name: string; status?: k8s.V1PodStatus }> => {
  const pods = await coreApi.listNamespacedPod({
    namespace: K8S_NAMESPACE,
    labelSelector: `${LABEL_JOB_ID}=${state.jobId}`,
  });

  const pod = pods.items[0];
  const name = pod?.metadata?.name;
  if (!name) {
    throw new NoJobPod(
      `No pod found for job ${state.backendJobName} (jobId=${state.jobId})`,
    );
  }

  return { name, status: pod.status };
};

const getJobPodName = async (state: JobState): Promise<string> =>
  (await getJobPod(state)).name;

const readContainerLog = async (
  podName: string,
  container: string,
): Promise<{ log: string; overLimit: boolean }> => {
  const logs = await coreApi.readNamespacedPodLog({
    name: podName,
    namespace: K8S_NAMESPACE,
    container,
    // The kubelet may stop a little short of the limit it is given.
    limitBytes: MAX_JOB_LOG_BYTES + 64 * 1024,
  });
  const log = typeof logs === "string" ? logs : String(logs);
  return { log, overLimit: Buffer.byteLength(log) > MAX_JOB_LOG_BYTES };
};

/** A container's log, or none when the call fails: a failed job's logs are read as far as they can be. */
const readPodContainerLog = async ({
  podName,
  container,
  abortSignal,
}: {
  podName: string;
  container: string;
  abortSignal: AbortSignal;
}): Promise<{ log?: string; overLimit: boolean }> => {
  try {
    return await readContainerLog(podName, container);
  } catch (error) {
    if (!abortSignal.aborted) {
      logger.warn(
        `Failed to read ${container} logs for pod ${podName}: ${(error as Error).message}`,
      );
    }
    return { overLimit: false };
  }
};

/**
 * A finished job's container logs and pod diagnostics, from one pod lookup.
 * The client takes no abort signal: past the deadline, a call that settles
 * late starts nothing further, and what it returns is dropped, not held.
 */
const readJobLogs = async (
  state: JobState,
  abortSignal: AbortSignal,
): Promise<JobLogs> => {
  const pod = await getJobPod(state);
  const podName = pod.name;
  abortSignal.throwIfAborted();
  // Before the logs, so nothing is awaited while they are held.
  const podStatus = await getPodFailureDiagnostics(state, pod, abortSignal);
  abortSignal.throwIfAborted();

  // A log is kept only while the read is live, so one container's log is not
  // held while the other's never comes.
  const logs: Partial<
    Record<"compiler" | "reader", { log?: string; overLimit: boolean }>
  > = {};
  const drop = () => {
    logs.compiler = undefined;
    logs.reader = undefined;
  };
  abortSignal.addEventListener("abort", drop);
  try {
    await Promise.all(
      (["compiler", "reader"] as const).map(async (container) => {
        const read = await readPodContainerLog({
          podName,
          container,
          abortSignal,
        });
        if (!abortSignal.aborted) {
          logs[container] = read;
        }
      }),
    );
  } finally {
    abortSignal.removeEventListener("abort", drop);
  }
  abortSignal.throwIfAborted();

  return {
    compileLog: logs.compiler?.log,
    readerLog: logs.reader?.log,
    ...podStatus,
  };
};

const fetchArtifact = async (
  state: JobState,
  signal: AbortSignal,
): Promise<Buffer> => {
  const { readerNonce } = state;
  if (readerNonce === undefined) {
    throw new JobOutputMissing(`jobId=${state.jobId} has no reader nonce`);
  }
  return withDeadline(
    LOG_READ_DEADLINE_MS,
    `Kubernetes artifact read for jobId=${state.jobId}`,
    // Missing only when the pod is gone or its log holds no artifact; a failed
    // call is any other error, which the caller may read again.
    async (abortSignal) => {
      let podName: string;
      try {
        podName = await getJobPodName(state);
      } catch (error) {
        if (error instanceof NoJobPod) {
          throw new JobOutputMissing(error.message);
        }
        throw error;
      }
      abortSignal.throwIfAborted();
      const { log, overLimit } = await readContainerLog(podName, "reader");
      abortSignal.throwIfAborted();
      if (overLimit) {
        throw new JobOutputTooLarge(
          `The reader log of jobId=${state.jobId} is over ${MAX_JOB_LOG_BYTES} bytes`,
        );
      }
      try {
        return parseArtifactLog(log, readerNonce);
      } catch (error) {
        if (error instanceof JobOutputTooLarge) {
          throw error;
        }
        throw new JobOutputMissing(
          `The reader log of jobId=${state.jobId} holds no readable artifact: ${describeError(error)}`,
        );
      }
    },
    signal,
  );
};

const getPodFailureDiagnostics = async (
  state: JobState,
  listed: { name: string; status?: k8s.V1PodStatus },
  abortSignal: AbortSignal,
): Promise<
  Pick<JobLogs, "diagnostics" | "outOfMemory" | "platformStopped">
> => {
  let podStatus: k8s.V1PodStatus | undefined;
  try {
    podStatus = (
      await coreApi.readNamespacedPod({
        name: listed.name,
        namespace: K8S_NAMESPACE,
      })
    ).status;
  } catch (error) {
    if (!abortSignal.aborted) {
      logger.warn(
        `Failed to read pod diagnostics for jobId=${state.jobId}: ${(error as Error).message}`,
      );
    }
    // The listing's status, a moment older, still records a disruption.
    if (listed.status === undefined) {
      return {};
    }
    podStatus = listed.status;
  }

  const containerStatuses = [
    ...(podStatus?.initContainerStatuses ?? []),
    ...(podStatus?.containerStatuses ?? []),
  ];
  const outOfMemory = containerStatuses.some(
    (containerStatus) =>
      containerStatus.state?.terminated?.reason === "OOMKilled" ||
      containerStatus.lastState?.terminated?.reason === "OOMKilled",
  );
  const statusMessages = containerStatuses.flatMap((containerStatus) =>
    [
      containerStatus.state?.waiting?.reason,
      containerStatus.state?.waiting?.message,
      containerStatus.state?.terminated?.reason,
      containerStatus.state?.terminated?.message,
      containerStatus.lastState?.terminated?.reason,
      containerStatus.lastState?.terminated?.message,
    ].filter(Boolean),
  );

  const conditionMessages = (podStatus?.conditions ?? []).flatMap((condition) =>
    [condition.reason, condition.message].filter(Boolean),
  );

  const diagnostics = [...statusMessages, ...conditionMessages]
    .join("\n")
    .trim();
  return {
    diagnostics: diagnostics || undefined,
    outOfMemory,
    // Kubernetes sets it on a pod it stops for a cause outside the pod: a
    // preemption, an eviction, a node's shutdown or loss.
    platformStopped: (podStatus?.conditions ?? []).some(
      ({ type, status }) => type === "DisruptionTarget" && status === "True",
    ),
  };
};

/**
 * Whether `error` is the API server's own answer, with status `code` and
 * reason `reason`, about the Job `name`, not an answer from something in front
 * of it.
 */
const isJobAnswer = (
  error: unknown,
  name: string,
  code: number,
  reason: string,
): boolean => {
  const { code: answered, body } = (error ?? {}) as {
    code?: unknown;
    body?: unknown;
  };
  if (answered !== code || typeof body !== "string") {
    return false;
  }
  try {
    const status = JSON.parse(body) as {
      kind?: unknown;
      reason?: unknown;
      details?: { group?: unknown; kind?: unknown; name?: unknown };
    } | null;
    return (
      status?.kind === "Status" &&
      status.reason === reason &&
      status.details?.group === "batch" &&
      status.details.kind === "jobs" &&
      status.details.name === name
    );
  } catch {
    return false;
  }
};

const checkJobStatus = async (state: JobState): Promise<CheckedJobStatus> => {
  try {
    const job = await withDeadline(
      REQUEST_DEADLINE_MS,
      `Kubernetes status read for jobId=${state.jobId}`,
      () =>
        batchApi.readNamespacedJob({
          name: state.backendJobName,
          namespace: K8S_NAMESPACE,
        }),
    );
    // A malformed answer, such as a null body, `{}` or a text page, is a failed
    // read too: the client decodes those without complaint.
    if (job.metadata?.name !== state.backendJobName) {
      throw new Error(`The answer is not the Job ${state.backendJobName}`);
    }
    for (const cond of job.status?.conditions ?? []) {
      if (cond.type === "Complete" && cond.status === "True") {
        return "succeeded";
      }
      if (cond.type === "Failed" && cond.status === "True") {
        return "failed";
      }
    }
    return "running";
  } catch (e) {
    // Deleted, as after its TTL, the Job takes its pod and the reader's log,
    // which carries the result, with it.
    if (isJobAnswer(e, state.backendJobName, 404, "NotFound")) {
      logger.warn(`Kubernetes no longer has the Job of jobId=${state.jobId}`);
      return "gone";
    }
    logger.warn(
      `Kubernetes status read for jobId=${state.jobId} failed (${(e as Error).message}); asking again at the next poll`,
    );
    return "unknown";
  }
};

/** Any rejection value as text, so logging it cannot throw. */
const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The pod's waiting reason, from its listing, else the Job's failure. Each of
 * the two calls has its own deadline, so a stalled listing still leaves the
 * Job's conditions to read.
 */
const getJobFailureReason = async (state: JobState): Promise<string> => {
  try {
    try {
      const pod = await withDeadline(
        REQUEST_DEADLINE_MS,
        `Kubernetes pod listing for jobId=${state.jobId}`,
        () => getJobPod(state),
      );

      for (const containerStatus of pod.status?.initContainerStatuses ?? []) {
        const waiting = containerStatus.state?.waiting;
        if (waiting) {
          return `${waiting.reason ?? "waiting"}: ${waiting.message ?? ""}`.trim();
        }
      }

      for (const containerStatus of pod.status?.containerStatuses ?? []) {
        const waiting = containerStatus.state?.waiting;
        if (waiting) {
          return `${waiting.reason ?? "waiting"}: ${waiting.message ?? ""}`.trim();
        }
      }
    } catch (error) {
      logger.warn(
        `Kubernetes pod listing for the failure of jobId=${state.jobId} failed (${describeError(error)}); reading the Job's conditions`,
      );
    }

    const job = await withDeadline(
      REQUEST_DEADLINE_MS,
      `Kubernetes failure read for jobId=${state.jobId}`,
      () =>
        batchApi.readNamespacedJob({
          name: state.backendJobName,
          namespace: K8S_NAMESPACE,
        }),
    );

    const conditions = job.status?.conditions ?? [];
    for (const cond of conditions) {
      if (cond.type === "Failed" && cond.status === "True") {
        if (cond.reason === "DeadlineExceeded") {
          return "timeout";
        }
        return cond.message ?? cond.reason ?? "unknown failure";
      }
    }
    return "unknown failure";
  } catch (error) {
    logger.warn(
      `Kubernetes Job read for the failure of jobId=${state.jobId} failed: ${describeError(error)}`,
    );
    return "unable to read job status";
  }
};

const recoverActiveJobsFromK8s = async (
  finishedSince: Date,
): Promise<JobState[]> => {
  const recoveredJobs: JobState[] = [];
  logger.info("Recovering active compile jobs from K8s...");

  // Rejects on a failed or stalled listing: its jobs would go untracked.
  const jobList = await withDeadline(
    REQUEST_DEADLINE_MS,
    "Kubernetes recovery job listing",
    () =>
      batchApi.listNamespacedJob({
        namespace: K8S_NAMESPACE,
        labelSelector: `app=${LABEL_APP},${LABEL_NETWORK_ID}=${NETWORK_LABEL_VALUE}`,
      }),
  );

  for (const job of jobList.items) {
    const jobId = job.metadata?.labels?.[LABEL_JOB_ID];
    if (!jobId) {
      continue;
    }

    // The same conditions checkJobStatus reads.
    const terminal = (job.status?.conditions ?? []).find(
      (c: k8s.V1JobCondition) =>
        (c.type === "Complete" || c.type === "Failed") && c.status === "True",
    );
    const finished = terminal?.lastTransitionTime
      ? {
          status:
            terminal.type === "Complete"
              ? ("succeeded" as const)
              : ("failed" as const),
          at: new Date(terminal.lastTransitionTime),
        }
      : undefined;

    if (terminal === undefined || (finished && finished.at >= finishedSince)) {
      const annotations = job.metadata?.annotations ?? {};
      const podSpec = job.spec?.template.spec;
      const compilerEnv =
        podSpec?.initContainers?.find(({ name }) => name === "compiler")?.env ??
        [];
      const readerEnv =
        podSpec?.containers.find(({ name }) => name === "reader")?.env ?? [];
      const state: JobState = {
        jobId,
        backendJobName: job.metadata?.name ?? jobName(jobId),
        contractClassId:
          annotations[ANNOTATION_CONTRACT_CLASS_ID] ?? "unknown-recovery",
        version: Number(annotations[ANNOTATION_VERSION]) || 0,
        githubUrl: annotations[ANNOTATION_GITHUB_URL] ?? "unknown-recovery",
        aztecVersion:
          annotations[ANNOTATION_AZTEC_VERSION] ?? "unknown-recovery",
        compilerImage: annotations[ANNOTATION_COMPILER_IMAGE] ?? COMPILER_IMAGE,
        createdAt: job.metadata?.creationTimestamp
          ? new Date(job.metadata.creationTimestamp)
          : new Date(),
        finished,
        commitHash: valueOf(compilerEnv, GIT_COMMIT_ENV),
        subPath: valueOf(compilerEnv, SUB_PATH_ENV),
        readerNonce: valueOf(readerEnv, READER_NONCE_ENV),
      };
      recoveredJobs.push(state);
      logger.info(
        `Recovered active job: ${state.backendJobName} (jobId=${jobId})`,
      );
    }
  }

  logger.info(`Recovery complete. ${recoveredJobs.length} active jobs found.`);
  return recoveredJobs;
};

export const createK8sBackend = (): CompileBackend => ({
  name: "k8s",
  init: () => {
    initK8sClient();
    logger.info("K8s client initialized");
    return Promise.resolve();
  },
  launch: (state: JobState, compileScript: string, signal: AbortSignal) =>
    createCompileJob(state, compileScript, signal),
  checkStatus: (state: JobState) => checkJobStatus(state),
  fetchArtifact,
  readLogs: async (state: JobState): Promise<JobLogs> => {
    try {
      return await withDeadline(
        LOG_READ_DEADLINE_MS,
        `Kubernetes log read for jobId=${state.jobId}`,
        (abortSignal) => readJobLogs(state, abortSignal),
      );
    } catch (error) {
      logger.warn(
        `Failed to read job logs for jobId=${state.jobId}: ${(error as Error).message}`,
      );
      return {};
    }
  },
  getFailureReason: (state: JobState) => getJobFailureReason(state),
  recoverActiveJobs: (finishedSince: Date) =>
    recoverActiveJobsFromK8s(finishedSince),
  getConfigStr: () =>
    `K8S_NAMESPACE=${K8S_NAMESPACE} MAX_CONCURRENT=${MAX_CONCURRENT_JOBS} COMPILER_IMAGE=${COMPILER_IMAGE}`,
});
