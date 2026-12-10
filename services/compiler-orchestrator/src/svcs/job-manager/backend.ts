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
   * Drawn for each launch and given to the reader alone: each of the reader's
   * marker lines carries it, and only lines carrying it are read as markers.
   * Absent on a job an earlier version launched: it is failed as internal.
   */
  readerNonce?: string;
};

/** The environment variables that carry JobState.readerNonce to the reader, and commitHash and subPath to the compile. */
export const READER_NONCE_ENV = "READER_NONCE";
export const GIT_COMMIT_ENV = "GIT_COMMIT";
export const SUB_PATH_ENV = "SUB_PATH";

/** The non-empty value of `name` in a container's recorded environment. */
export const valueOf = (
  environment: { name?: string; value?: string }[],
  name: string,
): string | undefined =>
  environment.find((variable) => variable.name === name && variable.value)
    ?.value;

export type JobScripts = {
  compileScript: string;
  readerScript: string;
};

export type JobLogs = {
  compileLog?: string;
  readerLog?: string;
  /** The backend's own status text: read for the failure stage and logged, never published. */
  diagnostics?: string;
  /** The backend's structured record says a container of the job was killed for memory. */
  outOfMemory?: boolean;
  /** When the backend recorded the job's end. */
  finishedAt?: Date;
  /** A container's log passed MAX_JOB_LOG_BYTES; only its start was read. */
  overLimit?: boolean;
};

/**
 * The most of one container's log a backend reads: one read's memory stays
 * bounded, and a result this large would not fit a message on the bus.
 */
export const MAX_JOB_LOG_BYTES = 16 * 1024 * 1024;

/**
 * Where compile jobs execute. The job manager owns input resolution, output
 * parsing, and result publishing; a backend only launches sandboxed compile
 * jobs and reports their status and raw logs back.
 */
export interface CompileBackend {
  readonly name: string;
  init(): Promise<void>;
  /**
   * Start the compile job. Must not throw for expected compile failures.
   * `signal` is checked when the launch starts, before any job definition is
   * registered and before the job is submitted or created; once it has
   * aborted, none of those starts. A call already handed to its client is not
   * recalled, and a job it starts is tracked when it succeeds.
   */
  launch(
    state: JobState,
    scripts: JobScripts,
    signal: AbortSignal,
  ): Promise<void>;
  checkStatus(state: JobState): Promise<"running" | "succeeded" | "failed">;
  /**
   * Raw logs after the job reached a terminal state. On success, readerLog
   * holds the reader's printed artifact, its markers carrying the job's
   * readerNonce.
   */
  readLogs(state: JobState): Promise<JobLogs>;
  /** Human-readable failure reason; the literal "timeout" on deadline kills. */
  getFailureReason(state: JobState): Promise<string>;
  /**
   * After an orchestrator restart, rediscover the jobs still running and those
   * that finished at or after `finishedSince`, whose result may not have been
   * published.
   */
  recoverActiveJobs(finishedSince: Date): Promise<JobState[]>;
  getConfigStr(): string;
}
