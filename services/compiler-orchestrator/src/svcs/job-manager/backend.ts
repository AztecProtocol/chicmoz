export type JobState = {
  jobId: string;
  backendJobName: string;
  contractClassId: string;
  version: number;
  githubUrl: string;
  gitRef?: string;
  /** Repository-relative real path of the compile directory, or undefined for the repository root. */
  subPath?: string;
  /**
   * The commit the orchestrator resolved from the request, which the job checks
   * out and whose sources a success publishes. Absent on a job recovered
   * without one, launched by an earlier version: it is failed as internal.
   */
  commitHash?: string;
  aztecVersion: string;
  compilerImage: string;
  createdAt: Date;
  /** Set by recovery on a job that had already finished: how and when the backend recorded its end. */
  finished?: { status: "succeeded" | "failed"; at: Date };
  /**
   * Drawn for each launch. On a backend whose artifact travels in a reader's
   * log, only the reader gets it; each of its marker lines carries it, and only
   * lines carrying it are read as markers.
   */
  readerNonce?: string;
};

export const GIT_COMMIT_ENV = "GIT_COMMIT";
export const SUB_PATH_ENV = "SUB_PATH";

export const valueOf = (
  environment: { name?: string; value?: string }[],
  name: string,
): string | undefined =>
  environment.find((variable) => variable.name === name && variable.value)
    ?.value;

export type JobLogs = {
  compileLog?: string;
  readerLog?: string;
  /** The backend's own status text: read for the failure stage and logged, never published. */
  diagnostics?: string;
  /** The backend's structured record says a container of the job was killed for memory. */
  outOfMemory?: boolean;
  /** The container's exit code from the backend's job status, never from the log. */
  exitCode?: number;
  /**
   * The backend's structured record says the platform stopped the attempt that
   * ended the job (a Spot reclaim, a node drain), not the job's own script: its
   * log shows how far the compile got, not why it failed.
   */
  platformStopped?: boolean;
  /**
   * This service cancelled the job after it waited this many seconds to run,
   * as the backend's record of the cancellation says: no attempt's log or
   * reason explains the failure.
   */
  waitedToRunSeconds?: number;
};

/**
 * A job's status as one read of its backend found it. "unknown" when the read
 * failed or found nothing: the job may still be running, and may still
 * succeed. "gone" when the backend answered that it no longer has the job, or
 * this service holds nothing to read it by: the job can deliver no result.
 */
export type CheckedJobStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "unknown"
  | "gone";

/** The most of one container's log a backend reads, so one read's memory stays bounded. */
export const MAX_JOB_LOG_BYTES = 16 * 1024 * 1024;

/** The most a success carries, artifact and listed sources together. */
export const MAX_JOB_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Where compile jobs execute. The job manager owns input resolution, source
 * listing and result publishing; a backend launches sandboxed compile jobs
 * and reports their status, artifact and logs back.
 */
export interface CompileBackend {
  readonly name: string;
  init(): Promise<void>;
  /**
   * Start the compile job. Must not throw for expected compile failures.
   * `signal` is checked when the launch starts, before any job definition is
   * registered and before the job is submitted or created; once it has
   * aborted, none of those starts and a call made before the job's write is
   * abandoned. The write that submits or creates the job is not recalled, nor
   * is the read of a Kubernetes Job its create found already there, and a job
   * they start is tracked when they succeed.
   */
  launch(
    state: JobState,
    compileScript: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Never rejects, and settles within a bounded time. */
  checkStatus(state: JobState): Promise<CheckedJobStatus>;
  /**
   * The artifact a succeeded job delivered, byte for byte; never read from
   * what the compile printed. Throws JobOutputMissing when there is none, and
   * JobOutputTooLarge past MAX_JOB_OUTPUT_BYTES before reading it. Once
   * `signal` aborts, it rejects and holds nothing it read.
   */
  fetchArtifact(state: JobState, signal: AbortSignal): Promise<Buffer>;
  /** Logs and status of a failed job, for its failure stage and public output. */
  readLogs(state: JobState): Promise<JobLogs>;
  /**
   * Human-readable failure reason; the literal "timeout" on deadline kills.
   * Never rejects, and settles within a bounded time.
   */
  getFailureReason(state: JobState): Promise<string>;
  /**
   * After an orchestrator restart, rediscover the jobs still running and those
   * that finished at or after `finishedSince`, whose result may not have been
   * published. Rejects when any read it needs fails, since a partial answer
   * would leave jobs untracked; each read has a deadline. An answer that lists
   * no jobs is a complete recovery.
   */
  recoverActiveJobs(finishedSince: Date): Promise<JobState[]>;
  getConfigStr(): string;
}
