import { type SourceVerificationFailureStage } from "@chicmoz-pkg/types";
import { createHash } from "crypto";
import { z } from "zod";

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

/** The text between the first `start` and the first `end` after it. */
const between = (
  text: string,
  start: string,
  end: string,
): string | undefined => {
  const at = text.indexOf(start);
  if (at === -1) {
    return undefined;
  }
  const from = at + start.length;
  const to = text.indexOf(end, from);
  return to === -1 ? undefined : text.slice(from, to);
};

/** The index of the first line at or after `from` that is exactly `line`. */
const indexOfLine = (text: string, line: string, from: number): number => {
  for (
    let at = text.indexOf(line, from);
    at !== -1;
    at = text.indexOf(line, at + 1)
  ) {
    if (
      (at === 0 || isLineTerminator(text[at - 1])) &&
      (at + line.length === text.length ||
        isLineTerminator(text[at + line.length]))
    ) {
      return at;
    }
  }
  return -1;
};

/** The text between the first line that is `start` and the next that is `end`. */
const betweenLines = (
  text: string,
  start: string,
  end: string,
): string | undefined => {
  const at = indexOfLine(text, start, 0);
  if (at === -1) {
    return undefined;
  }
  const from = at + start.length;
  const to = indexOfLine(text, end, from);
  return to === -1 ? undefined : text.slice(from, to);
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
    /pathspec|reference is not a tree|did not match any file\(s\) known to git|can't cd to/i.test(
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
  if (stageMarker === "SOURCE_EXTRACTION") {
    return "SOURCE_EXTRACTION";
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

const sourceRecordSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

/**
 * One reader-script line. The script escapes only backslashes, double quotes
 * and newlines; JSON forbids the other control characters raw.
 */
const parseSourceRecord = (
  line: string,
): z.infer<typeof sourceRecordSchema> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      line.replace(
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    );
  } catch {
    parsed = undefined;
  }
  const record = sourceRecordSchema.safeParse(parsed);
  if (!record.success) {
    throw new Error(
      `Could not parse source file record: ${line.slice(0, 200)}`,
    );
  }
  return record.data;
};

/** A finished job's output, as read, lacks part of what its reader wrote. */
export class IncompleteJobOutput extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteJobOutput";
  }
}

/**
 * The non-empty lines of `text`, one at a time: an array of every line of a
 * log of short lines costs many times the log's size.
 */
function* nonEmptyLines(text: string): Generator<string, undefined> {
  for (let from = 0; from < text.length; ) {
    const end = text.indexOf("\n", from);
    const to = end === -1 ? text.length : end;
    if (to > from) {
      yield text.slice(from, to);
    }
    from = to + 1;
  }
}

/**
 * How many non-empty lines `text` has, and the sha256 of their ASCII
 * characters, each line ending in a newline, as the reader computes it: a log
 * store replaces bytes that are not valid UTF-8.
 */
const linesSha256 = (text: string) => {
  const hash = createHash("sha256");
  let lines = 0;
  // Hashed in chunks: one update per short line costs far more.
  let chunk = "";
  for (const line of nonEmptyLines(text)) {
    chunk += `${line.replace(/\P{ASCII}/gu, "")}\n`;
    if (chunk.length >= 64 * 1024) {
      hash.update(chunk);
      chunk = "";
    }
    lines++;
  }
  return { lines, sha256: hash.update(chunk).digest("hex") };
};

/** The reader's check: its artifact's non-empty line count and their sha256, and its source records' sha256. */
const readerCheck = (readerLog: string) => {
  const section = betweenLines(
    readerLog,
    "===READER_CHECK_START===",
    "===READER_CHECK_END===",
  );
  // Four fields are already one too many, however long the section.
  const fields: string[] = [];
  for (const line of nonEmptyLines(section ?? "")) {
    const field = line.trim();
    if (field.length > 0 && fields.push(field) > 3) {
      break;
    }
  }
  const [lines, artifactSha256, sourcesSha256, ...rest] = fields;
  if (
    rest.length > 0 ||
    !/^\d{1,9}$/.test(lines ?? "") ||
    !/^[0-9a-f]{64}$/.test(artifactSha256 ?? "") ||
    !/^[0-9a-f]{64}$/.test(sourcesSha256 ?? "")
  ) {
    throw new IncompleteJobOutput(
      "Could not parse the reader's check from compile job logs",
    );
  }
  return { lines: Number(lines), artifactSha256, sourcesSha256 };
};

/**
 * The commit hash, artifact and source files a finished job's reader wrote.
 * Throws IncompleteJobOutput when a section or the reader's check is missing,
 * the commit hash is not one object id, or the check does not match: the log
 * was read before all of it could be.
 */
export const parseJobResults = (
  readerLog: string,
): {
  artifactJson: string;
  sourceFiles: Array<{ path: string; content: string }>;
  commitHash?: string;
} => {
  const commitLines = nonEmptyLines(
    between(
      readerLog,
      "===COMMIT_HASH_START===\n",
      "\n===COMMIT_HASH_END===",
    ) ?? "",
  );
  const commitHash = commitLines.next().value?.trim();
  // A SHA-1 or SHA-256 repository's object id, which the compile script always writes.
  if (
    !commitLines.next().done ||
    commitHash === undefined ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitHash)
  ) {
    throw new IncompleteJobOutput(
      "Could not parse commit hash from compile job logs",
    );
  }

  const artifact = between(
    readerLog,
    "===ARTIFACT_START===\n",
    "\n===ARTIFACT_END===",
  );
  if (artifact === undefined) {
    throw new IncompleteJobOutput(
      "Could not parse artifact from compile job logs",
    );
  }

  // A result must carry every listed file, so an unreadable listing fails the job.
  const sources = betweenLines(
    readerLog,
    "===SOURCES_START===",
    "===SOURCES_END===",
  );
  if (sources === undefined) {
    throw new IncompleteJobOutput(
      "Could not parse source files from compile job logs",
    );
  }

  const check = readerCheck(readerLog);
  const artifactRead = linesSha256(artifact);
  if (
    artifactRead.lines !== check.lines ||
    artifactRead.sha256 !== check.artifactSha256 ||
    linesSha256(sources).sha256 !== check.sourcesSha256
  ) {
    throw new IncompleteJobOutput(
      `Read ${artifactRead.lines} of ${check.lines} artifact lines, or the artifact or source records differ from what the reader wrote`,
    );
  }

  return {
    artifactJson: artifact.trim(),
    sourceFiles: Array.from(nonEmptyLines(sources), parseSourceRecord),
    commitHash,
  };
};
