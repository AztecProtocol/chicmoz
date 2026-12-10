import { type SourceVerificationFailureStage } from "@chicmoz-pkg/types";
import { createHash } from "crypto";
import { gunzipSync } from "zlib";
import { MAX_JOB_LOG_BYTES } from "./backend.js";

/**
 * The length of each base64 line the reader prints but the last: under half
 * of the 16 KiB line buffer of container runtimes, the shortest limit a log
 * path puts on a line.
 */
export const OUTPUT_LINE_LENGTH = 8192;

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

/** The index of the first line at or after `from` that is exactly `line`; lines end at "\n". */
const indexOfLine = (text: string, line: string, from: number): number => {
  for (
    let at = text.indexOf(line, from);
    at !== -1;
    at = text.indexOf(line, at + 1)
  ) {
    if (
      (at === 0 || text[at - 1] === "\n") &&
      (at + line.length === text.length || text[at + line.length] === "\n")
    ) {
      return at;
    }
  }
  return -1;
};

const getLastStageMarker = (compileLog = ""): string | undefined => {
  let last: string | undefined;
  for (const [, stage] of compileLog.matchAll(/===STAGE:([A-Z_]+)===/g)) {
    last = stage;
  }
  return last;
};

export const detectFailureStage = ({
  reason,
  compileLog,
  readerLog,
  podStatusOutput,
  fallbackStage,
}: {
  reason?: string;
  compileLog?: string;
  readerLog?: string;
  podStatusOutput?: string;
  fallbackStage?: SourceVerificationFailureStage;
}): SourceVerificationFailureStage => {
  const jobOutput = [compileLog, readerLog].filter(Boolean).join("\n");
  const combinedOutput = [jobOutput, podStatusOutput, reason]
    .filter(Boolean)
    .join("\n");

  if (reason === "timeout") {
    return "TIMEOUT";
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

/** A finished job's output, as read, lacks part of what its reader wrote. */
export class IncompleteJobOutput extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteJobOutput";
  }
}

/** A finished job's result, its artifact and listed sources, is over MAX_JOB_LOG_BYTES. */
export class JobOutputTooLarge extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobOutputTooLarge";
  }
}

/**
 * The non-empty lines of `text` from `from` on, one at a time: an array of
 * every line of a log of short lines costs many times the log's size.
 */
function* nonEmptyLines(text: string, from = 0): Generator<string, undefined> {
  for (let at = from; at < text.length; ) {
    const end = text.indexOf("\n", at);
    const to = end === -1 ? text.length : end;
    if (to > at) {
      yield text.slice(at, to);
    }
    at = to + 1;
  }
}

/** The reader's marker line `name`, carrying the job's nonce. */
export const readerMarker = (name: string, nonce: string): string =>
  `===${name}:${nonce}===`;

const BASE64_LINE = /^[A-Za-z0-9+/]+={0,2}$/;
const CHECK_LINE = /^artifact [0-9a-f]{64} \d{1,15}$/;

/**
 * The lines up to the line `end` that `keep` keeps. Another of the reader's
 * markers there, or no `end`, makes the read incomplete; a line `keep` does
 * not keep, as one the reader wrote to stderr, is skipped.
 */
const readSection = (
  lines: Iterator<string, undefined>,
  end: string,
  name: string,
  isMarker: (line: string) => boolean,
  keep: (line: string, kept: string[]) => boolean = () => false,
): string[] => {
  const kept: string[] = [];
  for (let next = lines.next(); !next.done; next = lines.next()) {
    if (next.value === end) {
      return kept;
    }
    if (isMarker(next.value)) {
      throw new IncompleteJobOutput(
        `Unexpected marker before the end of the ${name} in compile job logs`,
      );
    }
    if (keep(next.value, kept)) {
      kept.push(next.value);
    }
  }
  throw new IncompleteJobOutput(
    `Could not parse the ${name} from compile job logs`,
  );
};

/**
 * Keeps a base64 line, checked as it comes: only the last line of a section
 * may be shorter than OUTPUT_LINE_LENGTH or padded, so at most one is held
 * that is not the reader's.
 */
const keepBase64Line = (line: string, kept: string[]): boolean => {
  if (!BASE64_LINE.test(line)) {
    return false;
  }
  const previous = kept.at(-1);
  if (
    line.length > OUTPUT_LINE_LENGTH ||
    (previous !== undefined &&
      (previous.length !== OUTPUT_LINE_LENGTH || previous.endsWith("=")))
  ) {
    throw new IncompleteJobOutput(
      "The artifact lines in compile job logs are not as the reader wrote them",
    );
  }
  return true;
};

/** One check line, the first: a second already refuses the read. */
const keepCheckLine = (line: string, kept: string[]): boolean => {
  if (!CHECK_LINE.test(line)) {
    return false;
  }
  if (kept.length > 0) {
    throw new IncompleteJobOutput(
      "Could not parse the reader's check from compile job logs",
    );
  }
  return true;
};

/**
 * The bytes of gzipped base64 `lines` the reader says are `size` long. Bytes
 * that do not decompress to that size make the read incomplete: a log path
 * that repeats a line can make them inflate past it.
 */
const decodeArtifact = (lines: string[], size: number): Buffer => {
  const base64 = lines.join("");
  let bytes: Buffer | undefined;
  if (base64.length > 0 && base64.length % 4 === 0) {
    try {
      bytes = gunzipSync(Buffer.from(base64, "base64"), {
        // Zero is no valid maxOutputLength.
        maxOutputLength: Math.max(1, size),
        rejectGarbageAfterEnd: true,
      });
    } catch {
      bytes = undefined;
    }
  }
  if (bytes?.length !== size) {
    throw new IncompleteJobOutput(
      "Could not decompress the artifact from compile job logs",
    );
  }
  return bytes;
};

/**
 * The artifact a finished job's reader printed, byte for byte, read from the
 * first line that is its start marker carrying `nonce`. Any other line shaped
 * as a marker is skipped, so no other block in the log, complete or not, is
 * read in its place. Throws IncompleteJobOutput when a section or the check is
 * missing or the bytes differ from the check: the log was read before all of
 * it could be; and JobOutputTooLarge when the size the reader states is over
 * MAX_JOB_LOG_BYTES, before anything is inflated.
 */
export const parseArtifactLog = (readerLog: string, nonce: string): Buffer => {
  const isMarker = (line: string) =>
    line.startsWith("===") && line.endsWith(`:${nonce}===`);
  const start = readerMarker("ARTIFACT_GZIP_BASE64_START", nonce);
  const at = indexOfLine(readerLog, start, 0);
  if (at === -1) {
    throw new IncompleteJobOutput(
      "Could not find the artifact in compile job logs",
    );
  }
  const lines = nonEmptyLines(readerLog, at + start.length);
  const artifactLines = readSection(
    lines,
    readerMarker("ARTIFACT_GZIP_BASE64_END", nonce),
    "artifact",
    isMarker,
    keepBase64Line,
  );
  readSection(
    lines,
    readerMarker("READER_CHECK_START", nonce),
    "reader's check",
    isMarker,
  );
  const [check] = readSection(
    lines,
    readerMarker("READER_CHECK_END", nonce),
    "reader's check",
    isMarker,
    keepCheckLine,
  );
  if (check === undefined) {
    throw new IncompleteJobOutput(
      "Could not parse the reader's check from compile job logs",
    );
  }
  const [, sha256, size] = check.split(" ");
  // The size the reader states decides: a read that lost or repeated lines
  // is incomplete, never too large.
  if (Number(size) > MAX_JOB_LOG_BYTES) {
    throw new JobOutputTooLarge(
      `The compile job's artifact is over ${MAX_JOB_LOG_BYTES} bytes`,
    );
  }
  const artifact = decodeArtifact(artifactLines, Number(size));
  if (createHash("sha256").update(artifact).digest("hex") !== sha256) {
    throw new IncompleteJobOutput(
      "The artifact differs from what the reader wrote",
    );
  }
  return artifact;
};
