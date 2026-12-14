import { isRefusedForGood } from "@chicmoz-pkg/message-bus";
import type {
  CompileSourceRequestEvent,
  CompileSourceResultEvent,
} from "@chicmoz-pkg/message-registry";
import type { MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import {
  githubRepositoryUrlSchema,
  type SourceVerificationFailureStage,
} from "@chicmoz-pkg/types";
import { execFile } from "child_process";
import { createHash, randomBytes } from "crypto";
import { constants } from "fs";
import { mkdtemp, open, realpath, rm, stat } from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import { logger } from "../../logger.js";
import {
  COMPILER_IMAGE,
  EXECUTION_BACKEND,
  JOB_POLL_INTERVAL_MS,
  MAX_CONCURRENT_JOBS,
} from "../../environment.js";
import { publishResult } from "../message-bus/index.js";
import {
  type CheckedJobStatus,
  type CompileBackend,
  type JobLogs,
  type JobState,
  MAX_JOB_OUTPUT_BYTES,
} from "./backend.js";
import { createAwsBatchBackend } from "./backends/aws-batch.js";
import { createK8sBackend } from "./backends/k8s.js";
import {
  isValidAztecVersion,
  isValidGitRef,
  isValidSubPath,
  MAX_GIT_REF_LENGTH,
  MAX_SUB_PATH_LENGTH,
} from "./inputs.js";
import {
  detectFailureStage,
  JobOutputMissing,
  JobOutputTooLarge,
  queueCancelOutput,
} from "./job-output.js";
import {
  extractAztecVersionFromNargoToml,
  MAX_MANIFEST_BYTES,
} from "./manifest.js";
import { jobName } from "./naming.js";
import { buildCompileScript } from "./scripts.js";
import {
  CommitUnavailable,
  GIT_COMMAND_TIMEOUT_MS,
  listSourcesAt,
  type SourceFile,
  SourceListingRefused,
} from "./source-listing.js";

const backend: CompileBackend =
  EXECUTION_BACKEND === "aws-batch"
    ? createAwsBatchBackend()
    : createK8sBackend();

// --- In-memory state ---

const activeJobs = new Map<string, JobState>();

const MAX_COMPILE_OUTPUT_CHARS = 16 * 1024;
const execFileAsync = promisify(execFile);

// --- Helpers ---

type ResolveCompileInputsError = Error & {
  failureStage: SourceVerificationFailureStage;
  aztecVersion?: string;
};

const createResolveCompileInputsError = (
  failureStage: SourceVerificationFailureStage,
  message: string,
  aztecVersion?: string,
): ResolveCompileInputsError => {
  return Object.assign(new Error(message), {
    failureStage,
    aztecVersion,
  });
};

const trimCompileOutput = (output?: string): string | undefined => {
  const normalizedOutput = output?.trim();
  if (!normalizedOutput) {
    return undefined;
  }

  if (normalizedOutput.length <= MAX_COMPILE_OUTPUT_CHARS) {
    return normalizedOutput;
  }

  return `[truncated to last ${MAX_COMPILE_OUTPUT_CHARS} chars]\n${normalizedOutput.slice(-MAX_COMPILE_OUTPUT_CHARS)}`;
};

const summarizeFailure = (
  failureStage: SourceVerificationFailureStage,
): string => {
  switch (failureStage) {
    case "INPUT_VALIDATION":
      return "Compilation request validation failed";
    case "NARGO_DISCOVERY":
      return "Nargo.toml discovery failed";
    case "IMAGE_RESOLUTION":
      return "Compiler image resolution failed";
    case "CLONE":
      return "Repository clone failed";
    case "CHECKOUT":
      return "Repository checkout failed";
    case "COMPILE":
      return "Compilation failed";
    case "TRANSPILATION":
      return "Compilation failed during transpilation";
    case "ARTIFACT_DISCOVERY":
      return "Compiled artifact could not be found";
    case "ARTIFACT_VERIFICATION":
      return "Artifact verification failed";
    case "SOURCE_EXTRACTION":
      return "Compiled source extraction failed";
    case "TIMEOUT":
      return "Compilation job timed out";
    case "INTERNAL":
      return "Internal compilation error";
  }

  return "Internal compilation error";
};

/** Public output for a failure inside this service; its cause goes only to the log. */
const internalFailureOutput = (jobId: string): string =>
  `The compile job failed because of an internal error (job id ${jobId}). Please try again later.`;

const buildCompilerImage = (aztecVersion: string): string => {
  const normalizedAztecVersion = aztecVersion.replace(/^v/, "");
  const lastColonIndex = COMPILER_IMAGE.lastIndexOf(":");
  const slashIndex = COMPILER_IMAGE.lastIndexOf("/");

  if (lastColonIndex > slashIndex) {
    return `${COMPILER_IMAGE.slice(0, lastColonIndex)}:${normalizedAztecVersion}`;
  }

  return `${COMPILER_IMAGE}:${normalizedAztecVersion}`;
};

const runGit = async (
  args: string[],
  signal: AbortSignal,
  cwd?: string,
): Promise<{ stdout: string; stderr: string }> => {
  signal.throwIfAborted();
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: GIT_COMMAND_TIMEOUT_MS,
      signal,
    });

    return {
      stdout: stdout.toString(),
      stderr: stderr.toString(),
    };
  } catch (error) {
    const execError = error as NodeJS.ErrnoException & {
      killed?: boolean;
      signal?: NodeJS.Signals;
    };

    if (
      execError.killed === true ||
      execError.signal === "SIGTERM" ||
      execError.message.includes("timed out")
    ) {
      throw createResolveCompileInputsError(
        "TIMEOUT",
        `Git command timed out after ${GIT_COMMAND_TIMEOUT_MS}ms: git ${args.join(" ")}`,
      );
    }

    throw error;
  }
};

/** Whether the real path `target` is `root` or lies below it. */
const isWithin = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const cannotEnter = (subPath: string): ResolveCompileInputsError =>
  createResolveCompileInputsError(
    "CHECKOUT",
    `Could not enter sub-path: ${subPath}`,
  );

/**
 * The real path of the directory `subPath` names inside `checkout`, or of the
 * checkout without one. Any other sub-path fails at CHECKOUT, an absolute one
 * before any path is looked up.
 */
const enterSubPath = async (
  checkout: string,
  subPath: string | undefined,
): Promise<string> => {
  if (!subPath) {
    return realpath(checkout);
  }
  if (
    subPath.startsWith("/") ||
    subPath.startsWith("\\") ||
    path.isAbsolute(subPath)
  ) {
    throw cannotEnter(subPath);
  }
  const root = await realpath(checkout);
  try {
    const resolved = await realpath(path.resolve(root, subPath));
    if (isWithin(root, resolved) && (await stat(resolved)).isDirectory()) {
      return resolved;
    }
  } catch {
    // Unresolvable: refused below.
  }
  throw cannotEnter(subPath);
};

/**
 * The manifest at `manifestPath`, read only as a regular file of at most
 * MAX_MANIFEST_BYTES whose real path, parents included, lies inside
 * `checkout`; its type and size are checked on the handle the read uses.
 */
const readManifest = async (
  checkout: string,
  manifestPath: string,
): Promise<string> => {
  const resolved = await realpath(manifestPath);
  if (!isWithin(await realpath(checkout), resolved)) {
    throw new Error(`${manifestPath} resolves outside the checkout`);
  }

  const handle = await open(
    resolved,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_MANIFEST_BYTES) {
      throw new Error(`${manifestPath} is not a regular file of manifest size`);
    }
    const { size } = stats;
    // One byte more than its size, so a file that grew is caught.
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    let bytesRead: number;
    do {
      ({ bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      ));
      length += bytesRead;
    } while (bytesRead > 0 && length < buffer.length);
    if (length > size) {
      throw new Error(`${manifestPath} grew while it was read`);
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    await handle.close();
  }
};

type ResolvedInputs = {
  aztecVersion: string;
  compilerImage: string;
  commitHash: string;
  /** The sub-path's real path relative to the checkout's, undefined for its root. */
  subPath?: string;
};

const resolveCompileInputs = async (
  event: CompileSourceRequestEvent,
  signal: AbortSignal,
): Promise<ResolvedInputs> => {
  if (event.gitRef && !isValidGitRef(event.gitRef)) {
    throw createResolveCompileInputsError(
      "INPUT_VALIDATION",
      `Invalid git ref: ${event.gitRef}`,
    );
  }

  if (event.subPath && !isValidSubPath(event.subPath)) {
    throw createResolveCompileInputsError(
      "INPUT_VALIDATION",
      `Invalid sub-path: ${event.subPath}`,
    );
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "source-verify-"));

  try {
    try {
      await runGit(["clone", "--depth", "1", event.githubUrl, tempDir], signal);
    } catch (error) {
      throw createResolveCompileInputsError(
        "CLONE",
        `Failed to clone repository: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (event.gitRef) {
      try {
        await runGit(
          ["fetch", "--depth", "1", "origin", "--", event.gitRef],
          signal,
          tempDir,
        );
        await runGit(["checkout", "--detach", "FETCH_HEAD"], signal, tempDir);
      } catch (error) {
        throw createResolveCompileInputsError(
          "CHECKOUT",
          `Failed to checkout git ref ${event.gitRef}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    let commitHash: string;
    try {
      commitHash = (
        await runGit(["rev-parse", "HEAD"], signal, tempDir)
      ).stdout.trim();
    } catch (error) {
      // Only git exiting non-zero, as for a repository with no commit, which
      // clones without error; not a timeout, an abort or a failed spawn.
      if (typeof (error as { code?: unknown }).code !== "number") {
        throw error;
      }
      throw createResolveCompileInputsError(
        "CHECKOUT",
        "The repository has no commit to check out",
      );
    }
    // Only SHA-1 object ids: the job and the listing compare 40 characters.
    if (!/^[0-9a-f]{40}$/.test(commitHash)) {
      throw createResolveCompileInputsError(
        "CHECKOUT",
        "Only repositories with SHA-1 commit ids are supported",
      );
    }

    const repoPath = await enterSubPath(tempDir, event.subPath);
    // Its real path: the listing reads the commit's tree, where a link in the
    // path does not resolve.
    const subPath =
      path.relative(await realpath(tempDir), repoPath) || undefined;
    if (subPath !== undefined && !isValidSubPath(subPath)) {
      throw cannotEnter(event.subPath ?? subPath);
    }
    const nargoPath = path.join(repoPath, "Nargo.toml");

    let nargoToml: string;
    try {
      nargoToml = await readManifest(tempDir, nargoPath);
    } catch (error) {
      logger.warn(
        `Manifest read failed for jobId=${event.jobId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw createResolveCompileInputsError(
        "NARGO_DISCOVERY",
        `Could not find readable Nargo.toml at ${event.subPath ? `${event.subPath}/Nargo.toml` : "Nargo.toml"}`,
      );
    }

    const aztecVersion = extractAztecVersionFromNargoToml(nargoToml);
    if (!aztecVersion) {
      throw createResolveCompileInputsError(
        "NARGO_DISCOVERY",
        `Could not determine dependencies.aztec.tag from ${event.subPath ? `${event.subPath}/Nargo.toml` : "Nargo.toml"}`,
      );
    }
    if (!isValidAztecVersion(aztecVersion)) {
      throw createResolveCompileInputsError(
        "IMAGE_RESOLUTION",
        `dependencies.aztec.tag in ${event.subPath ? `${event.subPath}/Nargo.toml` : "Nargo.toml"} is not a compiler image tag`,
      );
    }

    const compilerImage = buildCompilerImage(aztecVersion);

    return { aztecVersion, compilerImage, commitHash, subPath };
  } finally {
    // Logged only: a leftover checkout must not change the request's outcome.
    await rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 200,
    }).catch((error: unknown) => {
      logger.warn(
        `Could not remove the checkout for jobId=${event.jobId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
};

const buildCompileOutput = (
  { compileLog, readerLog }: JobLogs,
  { readerNonce }: JobState,
): string | undefined => {
  const sections = [
    compileLog ? `=== compiler log ===\n${compileLog.trim()}` : undefined,
    readerLog ? `=== reader log ===\n${readerLog.trim()}` : undefined,
  ].filter(Boolean);
  const output = sections.join("\n\n");

  // The reader's markers carry the job's nonce, which is never published.
  return trimCompileOutput(
    readerNonce ? output.replaceAll(readerNonce, "") : output,
  );
};

const OUT_OF_MEMORY_LINE = "The compile job ran out of memory.";

const OVER_LIMIT_OUTPUT = `The compile job's output is larger than ${MAX_JOB_OUTPUT_BYTES / (1024 * 1024)} MiB, the most this service reads.`;

/**
 * A failed job's public output: its own logs, else the stage's fixed text
 * when the backend reported only diagnostics, which are never published. An
 * internal failure's is always the fixed text: its log can hold the result
 * upload's host.
 */
const buildFailedJobOutput = (
  state: JobState,
  logs: JobLogs,
  failureStage: SourceVerificationFailureStage,
): string | undefined => {
  if (logs.waitedToRunSeconds !== undefined) {
    return queueCancelOutput(logs.waitedToRunSeconds);
  }
  let output =
    failureStage === "INTERNAL"
      ? internalFailureOutput(state.jobId)
      : buildCompileOutput(logs, state);
  if (!output && logs.diagnostics) {
    output = summarizeFailure(failureStage);
  }
  if (!logs.outOfMemory) {
    return output;
  }
  return output ? `${output}\n\n${OUT_OF_MEMORY_LINE}` : OUT_OF_MEMORY_LINE;
};

// --- Job completion handling ---

// Restart recovery takes back the jobs that finished this recently: one left
// unpublished at shutdown, or finished while the service was down, still gets
// its result. A deploy waits this long after the last compile job stopped.
export const RECOVERY_LOOKBACK_MS = 40 * 60_000;

// Aborted on shutdown: polls under way handle no further job. Each poll keeps
// the signal it started with.
let stopping = new AbortController();
// Aborted once shutdown stops waiting for polls: the message bus closes next,
// so a job whose turn comes after that, or whose artifact or sources are still
// being read, is left for the next start.
let drainEnd = new AbortController();

// How long shutdown waits for polls under way: a backend read or publication
// can stall, and the message bus must still close before the process is killed.
export const SHUTDOWN_DRAIN_MS = 8_000;

// Finished jobs' results or logs are read and published one job at a time,
// across every poll, so memory stays one read's worth however many jobs
// finish together, as when recovery returns several after a restart. A turn
// lasts until its holder's calls settle.
let logTurns: Promise<void> = Promise.resolve();

/** Resolves when no other finished job is being handled; call the returned function to let the next one go. */
const takeLogTurn = async (): Promise<() => void> => {
  const previous = logTurns;
  const turn = Promise.withResolvers<void>();
  logTurns = turn.promise;
  await previous;
  return () => turn.resolve();
};

/** Whether shutdown stopped waiting for polls before this job was published. */
const leftAfterDrain = (state: JobState): boolean => {
  if (drainEnd.signal.aborted) {
    logger.warn(
      `Shut down before jobId=${state.jobId} was published; it is left for the next start to recover`,
    );
  }
  return drainEnd.signal.aborted;
};

const OVER_BROKER_LIMIT_OUTPUT =
  "The compile job's result is larger than the message broker accepts.";

const failureResult = (
  state: JobState,
  failureStage: SourceVerificationFailureStage,
  compileOutput: string | undefined,
  status: CompileSourceResultEvent["status"] = "compilation_failed",
): CompileSourceResultEvent => ({
  jobId: state.jobId,
  contractClassId: state.contractClassId,
  version: state.version,
  status,
  aztecVersion: state.aztecVersion,
  error: summarizeFailure(failureStage),
  failureStage,
  compileOutput,
});

/**
 * "refused" when the bus can never take `result`, which was then not appended;
 * "failed" when it may have been appended, or a later attempt may pass.
 */
const publish = async (
  state: JobState,
  result: CompileSourceResultEvent,
): Promise<"published" | "refused" | "failed"> => {
  try {
    await publishResult(result);
    return "published";
  } catch (error) {
    const refused = isRefusedForGood(error);
    logger.error(
      `Failed to publish the ${result.status} result of jobId=${state.jobId}${refused ? ", which can never be published" : ""}: ${(error as Error).message}`,
    );
    return refused ? "refused" : "failed";
  }
};

/**
 * A finished job's next try: publish `result` again as it is, or read a
 * succeeded job's result again. `attempted` is the digest of a success that
 * may already have reached the broker; explorer-api keeps a job's first
 * result, so a later try publishes that one again or nothing.
 */
type Pending = { result: CompileSourceResultEvent } | { attempted?: string };

/** Publishes `result`, kept for another try when this one failed but a later one may pass. */
const deliver = async (
  state: JobState,
  result: CompileSourceResultEvent,
): Promise<Pending | undefined> =>
  (await publish(state, result)) === "failed" ? { result } : undefined;

type PinnedJobState = JobState & { commitHash: string };

const isPinned = (state: JobState): state is PinnedJobState =>
  state.commitHash !== undefined;

/**
 * Publishes an internal failure for `state`'s job without reading any of its
 * output; `cause` goes only to the log. It reads nothing, so it does not wait
 * for the log turn, behind which it could miss the shutdown drain.
 */
const failAsInternal = async (
  state: JobState,
  cause: string,
): Promise<Pending | undefined> => {
  if (leftAfterDrain(state)) {
    return undefined;
  }
  logger.error(`Failing jobId=${state.jobId} as internal: ${cause}`);
  return deliver(
    state,
    failureResult(state, "INTERNAL", internalFailureOutput(state.jobId)),
  );
};

/** A finished job an earlier version launched, whichever way it ended. */
const failUnpinnedJob = (state: JobState): Promise<Pending | undefined> =>
  failAsInternal(
    state,
    "it has no pinned commit, so an earlier version launched it",
  );

/** A success result's content, so that a later try can tell it is the same. */
const digestOf = ({
  artifactJson = "",
  sourceFiles = [],
}: CompileSourceResultEvent): string => {
  const hash = createHash("sha256").update(
    `${artifactJson.length}:${artifactJson}`,
  );
  for (const { path: file, content } of sourceFiles) {
    hash.update(`${file.length}:${file}${content.length}:${content}`);
  }
  return hash.digest("hex");
};

/**
 * Reads a succeeded job's artifact and sources and publishes its success, or
 * the failure a read that cannot pass later ends in. `attempted`: see Pending.
 */
const handleJobCompletion = async (
  state: PinnedJobState,
  attempted?: string,
): Promise<Pending | undefined> => {
  logger.info(`Job completed successfully: ${state.backendJobName}`);
  const { commitHash } = state;
  const fail = async (
    failureStage: SourceVerificationFailureStage,
    compileOutput: string,
  ): Promise<Pending | undefined> => {
    if (leftAfterDrain(state)) {
      return undefined;
    }
    if (attempted === undefined) {
      return deliver(state, failureResult(state, failureStage, compileOutput));
    }
    logger.error(
      `Gave up the result of jobId=${state.jobId}: its success may have been delivered, and this try could not deliver it again (it ends at ${failureStage})`,
    );
    return undefined;
  };
  // `return await fail(...)`: the turn is released only once its publication settles.
  const releaseTurn = await takeLogTurn();
  try {
    if (leftAfterDrain(state)) {
      return undefined;
    }
    let artifact: Buffer;
    try {
      artifact = await backend.fetchArtifact(state, drainEnd.signal);
    } catch (e) {
      if (leftAfterDrain(state)) {
        return undefined;
      }
      logger.error(
        `Failed to read the result of jobId=${state.jobId}: ${(e as Error).message}`,
      );
      if (e instanceof JobOutputTooLarge) {
        return await fail("SOURCE_EXTRACTION", OVER_LIMIT_OUTPUT);
      }
      if (e instanceof JobOutputMissing) {
        // This service's failure, not the job's.
        return await fail("INTERNAL", internalFailureOutput(state.jobId));
      }
      return { attempted };
    }
    let sourceFiles: SourceFile[];
    try {
      sourceFiles = await listSourcesAt({
        githubUrl: state.githubUrl,
        commitHash,
        subPath: state.subPath,
        budgetBytes: MAX_JOB_OUTPUT_BYTES - artifact.length,
        signal: drainEnd.signal,
      });
    } catch (e) {
      if (leftAfterDrain(state)) {
        return undefined;
      }
      logger.error(
        `Failed to read the result of jobId=${state.jobId}: ${(e as Error).message}`,
      );
      // A requester can make the listing fail at will: none is tried again.
      if (e instanceof JobOutputTooLarge) {
        return await fail("SOURCE_EXTRACTION", OVER_LIMIT_OUTPUT);
      }
      if (e instanceof SourceListingRefused) {
        return await fail("SOURCE_EXTRACTION", e.message);
      }
      if (e instanceof CommitUnavailable) {
        return await fail(
          "CHECKOUT",
          `Could not fetch commit ${commitHash} again to list its sources`,
        );
      }
      return await fail("INTERNAL", internalFailureOutput(state.jobId));
    }
    const artifactJson = artifact.toString("utf8").trim();
    const result: CompileSourceResultEvent = {
      jobId: state.jobId,
      contractClassId: state.contractClassId,
      version: state.version,
      status: "success",
      aztecVersion: state.aztecVersion,
      artifactJson,
      sourceFiles,
      commitHash,
    };
    const digest = digestOf(result);
    if (attempted !== undefined && digest !== attempted) {
      logger.error(
        `Gave up the result of jobId=${state.jobId}: its success may have been delivered, and reading it again gives another`,
      );
      return undefined;
    }

    if (leftAfterDrain(state)) {
      return undefined;
    }
    const published = await publish(state, result);
    if (published === "failed") {
      return { attempted: digest };
    }
    if (published === "refused") {
      return await fail("SOURCE_EXTRACTION", OVER_BROKER_LIMIT_OUTPUT);
    }
    logger.info(
      `Published success result for jobId=${state.jobId}: commit ${commitHash}, ${sourceFiles.length} source files, artifact ${artifactJson.length} characters, sha256 ${createHash("sha256").update(artifactJson).digest("hex").slice(0, 16)}`,
    );
    return undefined;
  } finally {
    releaseTurn();
  }
};

const handleJobFailure = async (
  state: JobState,
): Promise<Pending | undefined> => {
  // Before the turn: it reads no log.
  const reason = await backend.getFailureReason(state);
  const releaseTurn = await takeLogTurn();
  try {
    return leftAfterDrain(state)
      ? undefined
      : await publishJobFailure(state, reason);
  } finally {
    releaseTurn();
  }
};

const publishJobFailure = async (
  state: JobState,
  reason: string,
): Promise<Pending | undefined> => {
  const logs = await backend.readLogs(state);
  if (leftAfterDrain(state)) {
    return undefined;
  }
  const failureStage = detectFailureStage({
    reason,
    exitCode: logs.exitCode,
    compileLog: logs.compileLog,
    readerLog: logs.readerLog,
    podStatusOutput: logs.diagnostics,
    platformStopped: logs.platformStopped,
    cancelledWhileWaiting: logs.waitedToRunSeconds !== undefined,
  });
  const status =
    failureStage === "TIMEOUT"
      ? ("timeout" as const)
      : failureStage === "CLONE"
        ? ("clone_failed" as const)
        : ("compilation_failed" as const);

  logger.warn(
    `Job failed: jobId=${state.jobId} backendJobName=${state.backendJobName} reason=${reason} diagnostics=${logs.diagnostics ?? "(none)"}`,
  );

  return deliver(
    state,
    failureResult(
      state,
      failureStage,
      buildFailedJobOutput(state, logs, failureStage),
      status,
    ),
  );
};

// --- Poll loop ---

let pollIntervalHandle: ReturnType<typeof setInterval> | null = null;

// Finished jobs whose result is being published. They stay in activeJobs until
// then, so a redelivered request is acknowledged rather than launched again,
// and overlapping polls skip them.
const finishingJobs = new Set<string>();
// Polls under way, which shutdown waits for.
const polls = new Set<Promise<void>>();

/**
 * How long a job's status may stay unknown, with no read in between finding
 * it, before the job fails as internal: the tolerance chosen for throttling,
 * a credentials refresh or an API server restart, not a bound on how long
 * they last. The job may still be running then, so none of its output is
 * read: a partial log reads as a stage it never failed at.
 */
export const STATUS_UNKNOWN_LIMIT_MS = 10 * 60_000;

// When, on the monotonic clock, each polled job's status reads began, in a
// row, to come back unknown: a step of the wall clock must not end a job.
const statusUnknownSince = new Map<string, number>();

/** How long the unbroken run of unknown statuses `state`'s job is in has lasted, this one recorded; undefined once the job is claimed. */
const unknownFor = (state: JobState): number | undefined => {
  if (!activeJobs.has(state.jobId) || finishingJobs.has(state.jobId)) {
    return undefined;
  }
  const now = performance.now();
  const since = statusUnknownSince.get(state.jobId) ?? now;
  statusUnknownSince.set(state.jobId, since);
  return now - since;
};

// A finished job whose result could not be read or published is tried again
// this long after its last try ended, until RECOVERY_LOOKBACK_MS after it
// finished: restart recovery's window, so a restart in between takes the job
// back and the two windows are one.
const RESULT_RETRY_INTERVAL_MS = 60_000;

// `due` and `giveUpAt` are on the monotonic clock: a wall-clock step moves
// neither.
type ResultRetry = Pending & { due: number; giveUpAt: number };

// Jobs whose result waits for a try. They stay in activeJobs: a redelivered
// request is acknowledged, and their status is not read again.
const resultRetries = new Map<string, ResultRetry>();
// Retries run one at a time, across polls.
let retrying = false;

const finish = async <S extends JobState>(
  state: S,
  handle: (state: S) => Promise<Pending | undefined>,
): Promise<void> => {
  // Another poll may have claimed it while this one waited for its status.
  if (!activeJobs.has(state.jobId) || finishingJobs.has(state.jobId)) {
    return;
  }
  finishingJobs.add(state.jobId);
  // A recovered job finished when its backend says; any other, about now.
  const finishedAt =
    performance.now() -
    Math.max(0, state.finished ? Date.now() - state.finished.at.getTime() : 0);
  let pending: Pending | undefined;
  try {
    pending = await handle(state);
  } finally {
    finishingJobs.delete(state.jobId);
    statusUnknownSince.delete(state.jobId);
    // Past the drain, the next start's recovery takes the job back.
    if (pending && !drainEnd.signal.aborted) {
      resultRetries.set(state.jobId, {
        ...pending,
        due: performance.now() + RESULT_RETRY_INTERVAL_MS,
        giveUpAt:
          resultRetries.get(state.jobId)?.giveUpAt ??
          finishedAt + RECOVERY_LOOKBACK_MS,
      });
    } else {
      activeJobs.delete(state.jobId);
      resultRetries.delete(state.jobId);
    }
  }
};

/** Whether a result of the job was handed to the bus, so may have reached the broker. */
const mayHaveReachedBroker = (retry: Pending): boolean =>
  "result" in retry || retry.attempted !== undefined;

const logGaveUp = (jobId: string): void => {
  logger.error(
    `Gave up publishing the result of jobId=${jobId}, ${RECOVERY_LOOKBACK_MS / 60_000} minutes after it finished; it may have been delivered`,
  );
};

/**
 * Ends a job's retries. A job none of whose results was handed to the bus,
 * since only its artifact reads failed, gets one internal failure; one whose
 * result may have reached the broker gets nothing more.
 */
const giveUp = async (state: JobState, retry: Pending): Promise<undefined> => {
  if (mayHaveReachedBroker(retry)) {
    logGaveUp(state.jobId);
    return undefined;
  }
  await failAsInternal(state, "no read of its artifact succeeded");
  return undefined;
};

const retryResult = (
  state: JobState,
  retry: ResultRetry,
): Promise<Pending | undefined> => {
  if (performance.now() >= retry.giveUpAt) {
    return giveUp(state, retry);
  }
  if ("result" in retry) {
    return leftAfterDrain(state)
      ? Promise.resolve(undefined)
      : deliver(state, retry.result);
  }
  // Only a succeeded job's reads are tried again.
  return isPinned(state)
    ? handleJobCompletion(state, retry.attempted)
    : giveUp(state, retry);
};

/**
 * Tries again the due result that has waited longest, unless another try is
 * under way: at most one per poll and one at a time, so many waiting jobs, or
 * a message bus that is down, see one try at a time. A job past its window
 * with nothing left to send is given up here, without taking the try.
 */
const retryDueResult = async (stop: AbortSignal): Promise<void> => {
  if (stop.aborted) {
    return;
  }
  const now = performance.now();
  let next: { state: JobState; retry: ResultRetry } | undefined;
  for (const [jobId, retry] of resultRetries) {
    const state = activeJobs.get(jobId);
    if (!state || finishingJobs.has(jobId)) {
      continue;
    }
    if (retry.giveUpAt <= now && mayHaveReachedBroker(retry)) {
      logGaveUp(jobId);
      activeJobs.delete(jobId);
      resultRetries.delete(jobId);
      continue;
    }
    if (retry.due > now && retry.giveUpAt > now) {
      continue;
    }
    if (!next || retry.due < next.retry.due) {
      next = { state, retry };
    }
  }
  if (!next || retrying) {
    return;
  }
  const { state, retry } = next;
  retrying = true;
  try {
    await finish(state, (job) => retryResult(job, retry));
  } finally {
    retrying = false;
  }
};

// Jobs whose status a poll is reading. Other polls skip them: a stalled read
// is never joined by more for the same job, and an earlier read that finds the
// job is never overtaken by a later one that does not.
const readingStatus = new Set<string>();

/** `state`'s job's status, as recovery saw it or as one read finds it now. */
const statusOf = async (state: JobState): Promise<CheckedJobStatus> => {
  if (state.finished) {
    return state.finished.status;
  }
  readingStatus.add(state.jobId);
  try {
    return await backend.checkStatus(state);
  } finally {
    readingStatus.delete(state.jobId);
  }
};

const pollActiveJobs = async (stop: AbortSignal): Promise<void> => {
  const jobs = Array.from(activeJobs.values());

  for (const state of jobs) {
    if (
      stop.aborted ||
      !activeJobs.has(state.jobId) ||
      finishingJobs.has(state.jobId) ||
      readingStatus.has(state.jobId) ||
      resultRetries.has(state.jobId)
    ) {
      continue;
    }
    const status = await statusOf(state);

    if (status === "unknown") {
      const elapsed = unknownFor(state);
      if (elapsed !== undefined && elapsed >= STATUS_UNKNOWN_LIMIT_MS) {
        await finish(state, (job) =>
          failAsInternal(
            job,
            `no read of its status succeeded for ${Math.round(elapsed / 1000)} s; its backend job may still be running`,
          ),
        );
      }
      continue;
    }
    if (status === "gone") {
      await finish(state, (job) =>
        failAsInternal(job, "its backend no longer has it"),
      );
      continue;
    }
    statusUnknownSince.delete(state.jobId);
    if (status === "running") {
      continue;
    }
    if (!isPinned(state)) {
      await finish(state, failUnpinnedJob);
    } else if (status === "succeeded") {
      await finish(state, handleJobCompletion);
    } else {
      await finish(state, handleJobFailure);
    }
  }
  await retryDueResult(stop);
};
export const startJobPoller = (): void => {
  if (pollIntervalHandle) {
    return;
  }
  if (stopping.signal.aborted) {
    stopping = new AbortController();
    drainEnd = new AbortController();
  }
  pollIntervalHandle = setInterval(() => {
    const poll: Promise<void> = pollActiveJobs(stopping.signal)
      .catch((e) => {
        logger.error(`Job poll error: ${(e as Error).message}`);
      })
      .finally(() => polls.delete(poll));
    polls.add(poll);
  }, JOB_POLL_INTERVAL_MS);
  logger.info(`Job poller started (interval: ${JOB_POLL_INTERVAL_MS}ms)`);
};

const stopJobPoller = (): void => {
  if (pollIntervalHandle) {
    clearInterval(pollIntervalHandle);
    pollIntervalHandle = null;
  }
};

/** Fails a request at INPUT_VALIDATION before git or the backend runs. */
const rejectInput = async (
  event: CompileSourceRequestEvent,
  compileOutput: string,
): Promise<void> => {
  logger.warn(
    `Rejected compile request jobId=${event.jobId}: ${compileOutput}`,
  );
  await publishResult({
    jobId: event.jobId,
    contractClassId: event.contractClassId,
    version: event.version,
    status: "compilation_failed",
    error: summarizeFailure("INPUT_VALIDATION"),
    failureStage: "INPUT_VALIDATION",
    compileOutput,
  });
};

// --- Public API ---

/**
 * Publishes one result for `event` or starts its job, and rejects when that
 * result cannot be published; a request whose job is already tracked is
 * acknowledged with neither. Once `signal` has aborted, this starts no git
 * command, launch or publication, signals a running git command (that process
 * only, not the helpers it started) and rejects with `signal.reason`. A launch
 * or publication already handed to its client is not recalled: when it
 * succeeds this fulfils, and a publication that fails rejects with its own
 * error.
 */
export const handleCompileRequest = async (
  event: CompileSourceRequestEvent,
  signal: AbortSignal,
): Promise<void> => {
  signal.throwIfAborted();
  if (activeJobs.has(event.jobId)) {
    logger.info(
      `Compile job for jobId=${event.jobId} is already running; acknowledging the redelivered request`,
    );
    return;
  }
  // A finishing job's compile is over: it only waits to be published. So is a
  // job recovered after it finished, before a poll claims it, and one whose
  // result waits for another try.
  const compiling = Array.from(activeJobs.values()).filter(
    ({ jobId, finished }) =>
      !finishingJobs.has(jobId) && !finished && !resultRetries.has(jobId),
  ).length;
  if (compiling >= MAX_CONCURRENT_JOBS) {
    logger.warn(
      `Max concurrent jobs (${MAX_CONCURRENT_JOBS}) reached, rejecting jobId=${event.jobId}`,
    );
    await publishResult({
      jobId: event.jobId,
      contractClassId: event.contractClassId,
      version: event.version,
      status: "compilation_failed",
      error: summarizeFailure("INTERNAL"),
      failureStage: "INTERNAL",
      compileOutput:
        "Server at maximum compilation capacity. Please try again later.",
    });
    return;
  }

  if (!githubRepositoryUrlSchema.safeParse(event.githubUrl).success) {
    await rejectInput(
      event,
      "Invalid repository URL. Only https://github.com/<owner>/<repo> repositories are allowed.",
    );
    return;
  }

  if (event.gitRef && !isValidGitRef(event.gitRef)) {
    await rejectInput(
      event,
      `Invalid git ref. Only alphanumeric characters, '.', '-', '_', and '/' are allowed, up to ${MAX_GIT_REF_LENGTH} characters.`,
    );
    return;
  }

  if (event.subPath && !isValidSubPath(event.subPath)) {
    await rejectInput(
      event,
      `Invalid sub-path. Only alphanumeric characters, '.', '-', '_', and '/' are allowed (no '..'), up to ${MAX_SUB_PATH_LENGTH} characters.`,
    );
    return;
  }

  const jName = jobName(event.jobId);

  let resolvedInputs: ResolvedInputs;

  try {
    resolvedInputs = await resolveCompileInputs(event, signal);
  } catch (error) {
    // An aborted git step is not the request's failure.
    signal.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    const failureStage =
      (error as Partial<ResolveCompileInputsError>).failureStage ?? "INTERNAL";
    const aztecVersion = (error as Partial<ResolveCompileInputsError>)
      .aztecVersion;

    logger.warn(
      `Failed to resolve compile inputs for jobId=${event.jobId}: ${message}`,
    );

    await publishResult({
      jobId: event.jobId,
      contractClassId: event.contractClassId,
      version: event.version,
      status: failureStage === "CLONE" ? "clone_failed" : "compilation_failed",
      aztecVersion,
      error: summarizeFailure(failureStage),
      failureStage,
      compileOutput:
        failureStage === "INTERNAL"
          ? internalFailureOutput(event.jobId)
          : trimCompileOutput(message),
    });
    return;
  }

  logger.info(
    `Resolved compile inputs for jobId=${event.jobId}: commit=${resolvedInputs.commitHash} subPath=${resolvedInputs.subPath ?? "(repo root)"} aztecVersion=${resolvedInputs.aztecVersion} compilerImage=${resolvedInputs.compilerImage}`,
  );

  const state: JobState = {
    jobId: event.jobId,
    backendJobName: jName,
    contractClassId: event.contractClassId,
    version: event.version,
    githubUrl: event.githubUrl,
    gitRef: event.gitRef,
    subPath: resolvedInputs.subPath,
    commitHash: resolvedInputs.commitHash,
    aztecVersion: resolvedInputs.aztecVersion,
    compilerImage: resolvedInputs.compilerImage,
    createdAt: new Date(),
    readerNonce: randomBytes(16).toString("hex"),
  };

  signal.throwIfAborted();
  try {
    await backend.launch(state, buildCompileScript(state.subPath), signal);
    activeJobs.set(event.jobId, state);
    logger.info(`Started compile job: jobId=${event.jobId} k8sJob=${jName}`);
  } catch (e) {
    signal.throwIfAborted();
    logger.error(
      `Failed to create compile job for jobId=${event.jobId}: ${(e as Error).message}`,
    );

    await publishResult({
      jobId: event.jobId,
      contractClassId: event.contractClassId,
      version: event.version,
      status: "compilation_failed",
      aztecVersion: state.aztecVersion,
      error: summarizeFailure("INTERNAL"),
      failureStage: "INTERNAL",
      compileOutput: internalFailureOutput(event.jobId),
    });
  }
};

// --- Recovery ---

// Tries in all, and the pause after each failed one.
export const RECOVERY_ATTEMPTS = 3;
export const RECOVERY_RETRY_DELAY_MS = 30_000;

/**
 * Tracks the jobs the backend still holds, trying RECOVERY_ATTEMPTS times
 * RECOVERY_RETRY_DELAY_MS apart. Rejects, naming the last failure, when no try
 * completes; tracks nothing from a failed one.
 */
export const recoverActiveJobs = async (): Promise<void> => {
  // One window for every try, so no job leaves it during the pauses.
  const finishedSince = new Date(Date.now() - RECOVERY_LOOKBACK_MS);
  for (let attempt = 1; ; attempt++) {
    try {
      const recovered = await backend.recoverActiveJobs(finishedSince);
      for (const state of recovered) {
        activeJobs.set(state.jobId, state);
      }
      return;
    } catch (error) {
      // On one line: a Kubernetes client error's message spans several.
      const cause = (
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      ).replace(/\s*\r?\n\s*/g, " ");
      if (attempt === RECOVERY_ATTEMPTS) {
        throw new Error(
          `Restart recovery failed ${attempt} times, last with ${cause}`,
          { cause: error },
        );
      }
      logger.warn(
        `Restart recovery failed (${cause}); trying again in ${RECOVERY_RETRY_DELAY_MS / 1000} s`,
      );
      await new Promise((resolve) =>
        setTimeout(resolve, RECOVERY_RETRY_DELAY_MS),
      );
    }
  }
};

// --- Service lifecycle ---

export const jobManagerService: MicroserviceBaseSvc = {
  svcId: "JOB_MANAGER",
  getConfigStr: () =>
    `EXECUTION_BACKEND=${EXECUTION_BACKEND} ${backend.getConfigStr()}`,
  init: () => backend.init(),
  health: () => true,
  shutdown: async (): Promise<void> => {
    stopJobPoller();
    // The message bus shuts down after this service: let polls under way
    // publish what they found finished.
    stopping.abort();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.allSettled(Array.from(polls)).then(() => true),
      new Promise<false>((resolve) => {
        deadline = setTimeout(() => resolve(false), SHUTDOWN_DRAIN_MS);
      }),
    ]);
    clearTimeout(deadline);
    drainEnd.abort();
    if (!drained) {
      logger.warn(
        `Job manager shut down with polls still under way; unpublished finished jobs: ${Array.from(finishingJobs).join(", ") || "none"}`,
      );
    }
    logger.info("Job manager shut down");
  },
};
