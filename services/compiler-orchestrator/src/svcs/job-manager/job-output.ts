import { type SourceVerificationFailureStage } from "@chicmoz-pkg/types";
import { createHash } from "crypto";
import { gunzipSync } from "zlib";
import { z } from "zod";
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
const indexOfLine = (
  text: string,
  line: string,
  from: number,
  ends: (char: string | undefined) => boolean = isLineTerminator,
): number => {
  for (
    let at = text.indexOf(line, from);
    at !== -1;
    at = text.indexOf(line, at + 1)
  ) {
    if (
      (at === 0 || ends(text[at - 1])) &&
      (at + line.length === text.length || ends(text[at + line.length]))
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

/**
 * `text` with each control character as a JSON escape, done in slices: one
 * replacement over a long line of them holds a part per character at once.
 */
const escapeControlCharacters = (text: string): string => {
  // eslint-disable-next-line no-control-regex
  if (!/[\u0000-\u001f]/.test(text)) {
    return text;
  }
  let escaped = "";
  for (let at = 0; at < text.length; at += 64 * 1024) {
    escaped += text.slice(at, at + 64 * 1024).replace(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  return escaped;
};

// Strict, so a record holding both contents matches neither.
const sourceRecordSchema = z.union([
  z.strictObject({
    path: z.string().min(1),
    content: z.string(),
  }),
  z
    .strictObject({
      path: z.string().min(1),
      contentBase64: z
        .string()
        .regex(/^[A-Za-z0-9+/]*={0,2}$/)
        .refine((base64) => base64.length % 4 === 0),
    })
    .transform(({ path, contentBase64 }) => ({
      path,
      content: Buffer.from(contentBase64, "base64").toString("utf8"),
    })),
]);

/**
 * One reader-script line. The reader gives the content in base64; the earlier
 * one escaped only backslashes, double quotes and newlines, and JSON forbids
 * the other control characters raw.
 */
const parseSourceRecord = (
  line: string,
): z.output<typeof sourceRecordSchema> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(escapeControlCharacters(line));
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

/** A finished job's output, decompressed and escaped for parsing, is over MAX_JOB_LOG_BYTES. */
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
 * The reader's marker lines. With a nonce, a marker carries it and a line
 * without it is never one; without, the earlier reader's markers.
 */
const readerMarkers = (nonce?: string) =>
  nonce === undefined
    ? {
        line: (name: string) => `===${name}===`,
        isMarker: (line: string) => line.startsWith("==="),
      }
    : {
        line: (name: string) => `===${name}:${nonce}===`,
        isMarker: (line: string) =>
          line.startsWith("===") && line.endsWith(`:${nonce}===`),
      };

type ReaderMarkers = ReturnType<typeof readerMarkers>;

/** The reader's marker line `name`, carrying `nonce` when the job has one. */
export const readerMarker = (name: string, nonce?: string): string =>
  readerMarkers(nonce).line(name);

const ARTIFACT_GZIP_START = "===ARTIFACT_GZIP_BASE64_START===";
const BASE64_LINE = /^[A-Za-z0-9+/]+={0,2}$/;
const CHECK_LINE = /^(artifact|sources) [0-9a-f]{64} \d{1,15}$/;
const CHECK_FILES = ["artifact", "sources"];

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
const keepBase64Line =
  (name: string) =>
  (line: string, kept: string[]): boolean => {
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
        `The ${name} lines in compile job logs are not as the reader wrote them`,
      );
    }
    return true;
  };

/**
 * The bytes of a gzipped base64 section the reader says are `size` long.
 * Bytes that do not decompress to that size make the read incomplete: a log
 * path that repeats a line can make them inflate past it.
 */
const decodeSection = (lines: string[], size: number, name: string): Buffer => {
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
      `Could not decompress the ${name} from compile job logs`,
    );
  }
  return bytes;
};

/** A control character but LF, which JSON.parse needs escaped in a record. */
const isControl = (unit: number) => unit < 0x20 && unit !== 0x0a;

const controlBytes = (bytes: Buffer): number => {
  let count = 0;
  for (const byte of bytes) {
    if (isControl(byte)) {
      count++;
    }
  }
  return count;
};

const controlCharacters = (text: string): number => {
  let count = 0;
  for (let at = 0; at < text.length; at++) {
    if (isControl(text.charCodeAt(at))) {
      count++;
    }
  }
  return count;
};

/** Each control character escaped for JSON.parse is five bytes more: they count toward the bound. */
const assertWithinBoundEscaped = (size: number, controls: number) => {
  if (size + 5 * controls > MAX_JOB_LOG_BYTES) {
    throw new JobOutputTooLarge(
      `The compile job's source files are over ${MAX_JOB_LOG_BYTES} bytes once escaped`,
    );
  }
};

const HEX_DIGITS = Buffer.from("0123456789abcdef", "latin1");

/**
 * `bytes` with each of its `controls` control characters as a JSON escape.
 * Done on bytes, so no string of the whole listing, nor an escaped copy of
 * one, is ever held.
 */
const escapeControlBytes = (bytes: Buffer, controls: number): Buffer => {
  if (controls === 0) {
    return bytes;
  }
  const escaped = Buffer.allocUnsafe(bytes.length + 5 * controls);
  let to = 0;
  for (const byte of bytes) {
    if (isControl(byte)) {
      to += escaped.write("\\u00", to, "latin1");
      escaped[to++] = HEX_DIGITS[byte >> 4];
      escaped[to++] = HEX_DIGITS[byte & 0xf];
    } else {
      escaped[to++] = byte;
    }
  }
  return escaped;
};

/** The records of a listing, one per LF-terminated line, each decoded on its own. */
function* listingRecords(listing: Buffer): Generator<string, undefined> {
  for (let at = 0; at < listing.length; ) {
    const end = listing.indexOf(0x0a, at);
    const to = end === -1 ? listing.length : end;
    if (to > at) {
      yield listing.toString("utf8", at, to);
    }
    at = to + 1;
  }
}

const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * The artifact and source records of a reader that prints them gzipped, read
 * from `lines`, which start after its artifact marker.
 */
const readGzipOutput = (
  lines: Iterator<string, undefined>,
  { line: marker, isMarker }: ReaderMarkers,
) => {
  const artifactLines = readSection(
    lines,
    marker("ARTIFACT_GZIP_BASE64_END"),
    "artifact",
    isMarker,
    keepBase64Line("artifact"),
  );
  readSection(
    lines,
    marker("SOURCES_GZIP_BASE64_START"),
    "source files",
    isMarker,
  );
  const sourceLines = readSection(
    lines,
    marker("SOURCES_GZIP_BASE64_END"),
    "source files",
    isMarker,
    keepBase64Line("source files"),
  );
  readSection(lines, marker("READER_CHECK_START"), "reader's check", isMarker);
  const check = readSection(
    lines,
    marker("READER_CHECK_END"),
    "reader's check",
    isMarker,
    // In the reader's order: a log path that loses one line and repeats
    // another must not pass off one file's size as the other's.
    (line, kept) => {
      if (!CHECK_LINE.test(line)) {
        return false;
      }
      if (!line.startsWith(`${CHECK_FILES[kept.length]} `)) {
        throw new IncompleteJobOutput(
          "Could not parse the reader's check from compile job logs",
        );
      }
      return true;
    },
  );
  if (check.length !== CHECK_FILES.length) {
    throw new IncompleteJobOutput(
      "Could not parse the reader's check from compile job logs",
    );
  }
  const [, artifactSha256, artifactSize] = (check[0] ?? "").split(" ");
  const [, sourcesSha256, sourcesSize] = (check[1] ?? "").split(" ");
  // The sizes the reader states decide, before anything is inflated: a read
  // that lost or repeated lines is incomplete, never too large.
  if (Number(artifactSize) + Number(sourcesSize) > MAX_JOB_LOG_BYTES) {
    throw new JobOutputTooLarge(
      `The compile job's output is over ${MAX_JOB_LOG_BYTES} bytes`,
    );
  }

  const artifact = decodeSection(
    artifactLines,
    Number(artifactSize),
    "artifact",
  );
  const sources = decodeSection(
    sourceLines,
    Number(sourcesSize),
    "source files",
  );
  // Hashed as bytes: decoding replaces what is not UTF-8.
  if (
    sha256(artifact) !== artifactSha256 ||
    sha256(sources) !== sourcesSha256
  ) {
    throw new IncompleteJobOutput(
      "The artifact or source records differ from what the reader wrote",
    );
  }
  const controls = controlBytes(sources);
  assertWithinBoundEscaped(artifact.length + sources.length, controls);

  return {
    artifactJson: artifact.toString("utf8").trim(),
    sourceFiles: Array.from(
      listingRecords(escapeControlBytes(sources, controls)),
      parseSourceRecord,
    ),
  };
};

// A SHA-1 or SHA-256 repository's object id, which the compile script always writes.
const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type JobResults = {
  artifactJson: string;
  sourceFiles: Array<{ path: string; content: string }>;
  commitHash?: string;
};

/**
 * The output of a reader whose markers carry `nonce`, from the first line
 * that is its commit marker. Any other line shaped as a marker is skipped, so
 * no other block in the log, complete or not, is read in its place.
 */
const parseNoncedOutput = (readerLog: string, nonce: string): JobResults => {
  const markers = readerMarkers(nonce);
  const start = markers.line("COMMIT_HASH_START");
  const at = indexOfLine(readerLog, start, 0, (char) => char === "\n");
  if (at === -1) {
    throw new IncompleteJobOutput(
      "Could not parse commit hash from compile job logs",
    );
  }
  const lines = nonEmptyLines(readerLog, at + start.length);
  const notOneCommit = () =>
    new IncompleteJobOutput(
      "Could not parse commit hash from compile job logs",
    );
  // One line is the most it holds: a second already refuses the read.
  const [commitHash] = readSection(
    lines,
    markers.line("COMMIT_HASH_END"),
    "commit hash",
    markers.isMarker,
    (line, kept) => {
      if (line.startsWith("===")) {
        return false;
      }
      if (kept.length > 0) {
        throw notOneCommit();
      }
      return true;
    },
  ).map((line) => line.trim());
  if (commitHash === undefined || !COMMIT_HASH.test(commitHash)) {
    throw notOneCommit();
  }
  readSection(
    lines,
    markers.line("ARTIFACT_GZIP_BASE64_START"),
    "artifact",
    markers.isMarker,
  );
  return { ...readGzipOutput(lines, markers), commitHash };
};

/**
 * The commit hash, artifact and source files a finished job's reader wrote,
 * read by `readerNonce` when the job has one. The reader prints them gzipped;
 * a job started by the earlier reader prints them as they are, which is read
 * too. Throws IncompleteJobOutput when a section or the reader's check is
 * missing, the commit hash is not one object id, or the check does not match:
 * the log was read before all of it could be; and JobOutputTooLarge when the
 * output, decompressed and escaped for parsing, is over MAX_JOB_LOG_BYTES.
 */
export const parseJobResults = (
  readerLog: string,
  readerNonce?: string,
): JobResults => {
  if (readerNonce !== undefined) {
    return parseNoncedOutput(readerLog, readerNonce);
  }
  const commitLines = nonEmptyLines(
    between(
      readerLog,
      "===COMMIT_HASH_START===\n",
      "\n===COMMIT_HASH_END===",
    ) ?? "",
  );
  const commitHash = commitLines.next().value?.trim();
  if (
    !commitLines.next().done ||
    commitHash === undefined ||
    !COMMIT_HASH.test(commitHash)
  ) {
    throw new IncompleteJobOutput(
      "Could not parse commit hash from compile job logs",
    );
  }

  // The first artifact marker after the commit hash says which reader wrote
  // the log; a malformed gzipped block is never read the earlier way. Lines
  // end at "\n" only here, as the gzipped sections are read.
  const commitEnd = readerLog.indexOf(
    "\n===COMMIT_HASH_END===",
    readerLog.indexOf("===COMMIT_HASH_START===\n"),
  );
  const isNewline = (char: string | undefined) => char === "\n";
  const gzipAt = indexOfLine(
    readerLog,
    ARTIFACT_GZIP_START,
    commitEnd + 1,
    isNewline,
  );
  const earlierAt = indexOfLine(
    readerLog,
    "===ARTIFACT_START===",
    commitEnd + 1,
    isNewline,
  );
  if (gzipAt !== -1 && (earlierAt === -1 || gzipAt < earlierAt)) {
    return {
      ...readGzipOutput(
        nonEmptyLines(readerLog, gzipAt + ARTIFACT_GZIP_START.length),
        readerMarkers(),
      ),
      commitHash,
    };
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
  assertWithinBoundEscaped(
    Buffer.byteLength(artifact) + Buffer.byteLength(sources),
    controlCharacters(sources),
  );

  return {
    artifactJson: artifact.trim(),
    sourceFiles: Array.from(nonEmptyLines(sources), parseSourceRecord),
    commitHash,
  };
};
