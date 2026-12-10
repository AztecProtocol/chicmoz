export type JobState = {
  jobId: string;
  backendJobName: string;
  contractClassId: string;
  version: number;
  githubUrl: string;
  gitRef?: string;
  subPath?: string;
  aztecVersion: string;
  compilerImage: string;
  createdAt: Date;
  /** Set by recovery on a job that had already finished: how and when the backend recorded its end. */
  finished?: { status: "succeeded" | "failed"; at: Date };
  /**
   * Drawn for each launch and given to the reader alone: each of the reader's
   * marker lines carries it, and only lines carrying it are read as markers.
   * Absent on a job an earlier version launched, whose output is read as it
   * was then.
   */
  readerNonce?: string;
};

/** The environment variable that carries JobState.readerNonce to the reader. */
export const READER_NONCE_ENV = "READER_NONCE";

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
   * holds the reader's output, its markers carrying the job's readerNonce.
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
