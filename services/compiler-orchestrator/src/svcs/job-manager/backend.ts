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
};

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
};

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
   * contains the ===ARTIFACT_START===/... delimited result markers.
   */
  readLogs(state: JobState): Promise<JobLogs>;
  /** Human-readable failure reason; the literal "timeout" on deadline kills. */
  getFailureReason(state: JobState): Promise<string>;
  /** Rediscover jobs still running after an orchestrator restart. */
  recoverActiveJobs(): Promise<JobState[]>;
  getConfigStr(): string;
}
