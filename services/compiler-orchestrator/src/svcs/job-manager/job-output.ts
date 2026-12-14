import { type SourceVerificationFailureStage } from "@chicmoz-pkg/types";

// A job's output can be long, so everything below is linear in its length:
// alternations of literals, repetitions that cannot overlap from one start to
// the next, and scans by index.

const isLineTerminator = (char: string | undefined): boolean =>
  char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";

/**
 * Whether a match of `head` is followed, on the line where that match ends, by
 * a match of `tail`: what `head.*tail` tests. `head` must be global, and no
 * two of its matches may overlap. `tail` is tested on the rest of each line,
 * so it must be neither global nor sticky nor anchored at the start.
 */
const followedOnItsLine = (
  text: string,
  head: RegExp,
  tail: RegExp,
): boolean => {
  // The end of the last line searched; a later match ending on that line
  // would search only part of the same text again.
  let searchedTo = -1;
  for (const match of text.matchAll(head)) {
    const from = match.index + match[0].length;
    if (from <= searchedTo) {
      continue;
    }
    searchedTo = from;
    while (searchedTo < text.length && !isLineTerminator(text[searchedTo])) {
      searchedTo++;
    }
    if (tail.test(text.slice(from, searchedTo))) {
      return true;
    }
  }
  return false;
};

const getLastStageMarker = (compileLog = ""): string | undefined => {
  let last: string | undefined;
  for (const [, stage] of compileLog.matchAll(/===STAGE:([A-Z_]+)===/g)) {
    last = stage;
  }
  return last;
};

/** The exit code of the Batch upload step when it could not store the artifact. */
export const RESULT_UPLOAD_EXIT_CODE = 75;

export const detectFailureStage = ({
  reason,
  exitCode,
  compileLog,
  readerLog,
  podStatusOutput,
  platformStopped,
  cancelledWhileWaiting,
  fallbackStage,
}: {
  reason?: string;
  exitCode?: number;
  compileLog?: string;
  readerLog?: string;
  podStatusOutput?: string;
  platformStopped?: boolean;
  cancelledWhileWaiting?: boolean;
  fallbackStage?: SourceVerificationFailureStage;
}): SourceVerificationFailureStage => {
  const jobOutput = [compileLog, readerLog].filter(Boolean).join("\n");
  const combinedOutput = [jobOutput, podStatusOutput, reason]
    .filter(Boolean)
    .join("\n");

  // An earlier attempt's reason or log tells how that attempt ended, not why
  // the job did.
  if (cancelledWhileWaiting) {
    return "INTERNAL";
  }

  if (reason === "timeout") {
    return "TIMEOUT";
  }

  // The stage markers of a stopped job's log name where it was, not a fault.
  if (platformStopped) {
    return "INTERNAL";
  }

  // The upload step's exit code takes precedence over any text the log holds.
  // A job whose image cannot be pulled never runs, so never exits with it.
  if (exitCode === RESULT_UPLOAD_EXIT_CODE) {
    return "INTERNAL";
  }

  if (
    /ErrImagePull|ImagePullBackOff|InvalidImageName|Back-off pulling image|Failed to pull image|pull access denied|manifest unknown|no such image|failed to resolve reference|CannotPullContainerError/i.test(
      combinedOutput,
    )
  ) {
    return "IMAGE_RESOLUTION";
  }

  // Backend text names the job's containers and image, so the stages below
  // are read from the job's own output only.
  if (/Invalid git ref|Invalid sub-path/i.test(jobOutput)) {
    return "INPUT_VALIDATION";
  }

  if (
    /Selected artifact is not transpiled|Compiled artifact is still not transpiled|Transpiler doesn't know how to process/i.test(
      jobOutput,
    ) ||
    // No match of the head starts inside another, as the helper requires.
    followedOnItsLine(
      jobOutput,
      /thread '\s*<unnamed>' panicked at /gi,
      /transpile/i,
    )
  ) {
    return "TRANSPILATION";
  }

  if (
    /No compiled artifact found after compile|No compiled artifact found after workspace compile|NO_ARTIFACT_FOUND|Could not parse artifact from job pod logs/i.test(
      jobOutput,
    )
  ) {
    return "ARTIFACT_DISCOVERY";
  }

  if (
    /pathspec|reference is not a tree|did not match any file\(s\) known to git|can't cd to|is not on a branch or tag of the repository/i.test(
      jobOutput,
    )
  ) {
    return "CHECKOUT";
  }

  if (
    /fatal: repository|Could not resolve host|unable to access|Authentication failed/i.test(
      jobOutput,
    ) ||
    followedOnItsLine(jobOutput, /repository /gi, / not found/i)
  ) {
    return "CLONE";
  }

  const stageMarker = getLastStageMarker(compileLog);
  if (stageMarker === "CLONE") {
    return "CLONE";
  }
  if (stageMarker === "CHECKOUT") {
    return "CHECKOUT";
  }
  if (stageMarker === "ARTIFACT_DISCOVERY") {
    return "ARTIFACT_DISCOVERY";
  }
  if (stageMarker === "COMPILE") {
    return "COMPILE";
  }

  if (
    /Compiling contract|Running compile command|bb exited with code|nargo|compile/i.test(
      jobOutput,
    )
  ) {
    return "COMPILE";
  }

  return fallbackStage ?? "INTERNAL";
};

const plural = (count: number, unit: string): string =>
  `${count} ${unit}${count === 1 ? "" : "s"}`;

/**
 * Public output for a job cancelled after waiting `seconds` to run. It names
 * no cause: a long wait alone does not show which one.
 */
export const queueCancelOutput = (seconds: number): string =>
  `The compile job was cancelled after waiting ${seconds % 60 === 0 ? plural(seconds / 60, "minute") : plural(seconds, "second")} to run. Please try again later.`;

/** A succeeded job's result, its artifact and listed sources, is over MAX_JOB_OUTPUT_BYTES. */
export class JobOutputTooLarge extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobOutputTooLarge";
  }
}

/** A succeeded job delivered no artifact this service can read. */
export class JobOutputMissing extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobOutputMissing";
  }
}
