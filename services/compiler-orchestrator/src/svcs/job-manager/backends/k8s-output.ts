import { createHash } from "crypto";
import { gunzipSync } from "zlib";
import { MAX_JOB_OUTPUT_BYTES, READER_NONCE_ENV } from "../backend.js";
import { JobOutputTooLarge } from "../job-output.js";
import { ARTIFACT_FILE } from "../scripts.js";

// The Kubernetes reader container's output: the artifact, framed so the
// orchestrator reads it back from that container's log alone.

/**
 * The length of each base64 line the reader prints but the last: under half
 * of the 16 KiB line buffer of container runtimes, the shortest limit a log
 * path puts on a line.
 */
export const OUTPUT_LINE_LENGTH = 8192;

// The artifact, gzipped, in base64 lines of OUTPUT_LINE_LENGTH: no log path
// splits or rewrites a line that short, whatever the file's own lines and
// bytes. The check follows: the artifact's sha256, which tells a complete read
// of the job's log from one missing lines (a log store can serve a batch of a
// stream's events after later ones), and its size, so a read that lost or
// repeated lines is never judged too large. Each marker line carries the job's
// nonce, read from the shell variable READER_NONCE_ENV names, exported or not.
// POSIX and BusyBox only: the k8s reader runs on Alpine.
export const buildReaderScript = (): string => {
  const marker = (name: string) => `echo "===${name}:$${READER_NONCE_ENV}==="`;
  return `set -e
ARTIFACT_FILE=${ARTIFACT_FILE}
if [ -L /output ] || [ -L /output/artifact ] || [ -L "$ARTIFACT_FILE" ] || [ ! -f "$ARTIFACT_FILE" ]; then echo "NO_ARTIFACT_FOUND"; exit 1; fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
gzip -c < "$ARTIFACT_FILE" > "$WORK/artifact.gz"
ARTIFACT_SHA256=$(sha256sum "$ARTIFACT_FILE")
ARTIFACT_SIZE=$(($(wc -c < "$ARTIFACT_FILE")))
${marker("ARTIFACT_GZIP_BASE64_START")}
base64 -w ${OUTPUT_LINE_LENGTH} "$WORK/artifact.gz"
${marker("ARTIFACT_GZIP_BASE64_END")}
${marker("READER_CHECK_START")}
echo "artifact \${ARTIFACT_SHA256%% *} $ARTIFACT_SIZE"
${marker("READER_CHECK_END")}
`;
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
 * markers there, or no `end`, refuses the read; a line `keep` does not keep,
 * as one the reader wrote to stderr, is skipped.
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
      throw new Error(
        `Unexpected marker before the end of the ${name} in the reader log`,
      );
    }
    if (keep(next.value, kept)) {
      kept.push(next.value);
    }
  }
  throw new Error(`Could not parse the ${name} from the reader log`);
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
    throw new Error(
      "The artifact lines in the reader log are not as the reader wrote them",
    );
  }
  return true;
};

const keepCheckLine = (line: string, kept: string[]): boolean => {
  if (!CHECK_LINE.test(line)) {
    return false;
  }
  if (kept.length > 0) {
    throw new Error("Could not parse the reader's check from the reader log");
  }
  return true;
};

/**
 * The bytes of gzipped base64 `lines` the reader says are `size` long. Bytes
 * that do not decompress to that size refuse the read: a log path that
 * repeats a line can make them inflate past it.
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
    throw new Error("Could not decompress the artifact from the reader log");
  }
  return bytes;
};

/**
 * The artifact a finished job's reader printed, byte for byte, read from the
 * first line that is its start marker carrying `nonce`. Any other line shaped
 * as a marker is skipped, so no other block in the log, complete or not, is
 * read in its place. Throws when a section or the check is missing or the
 * bytes differ from the check, and JobOutputTooLarge when the size the reader
 * states is over MAX_JOB_OUTPUT_BYTES, before anything is inflated.
 */
export const parseArtifactLog = (readerLog: string, nonce: string): Buffer => {
  const isMarker = (line: string) =>
    line.startsWith("===") && line.endsWith(`:${nonce}===`);
  const start = readerMarker("ARTIFACT_GZIP_BASE64_START", nonce);
  const at = indexOfLine(readerLog, start, 0);
  if (at === -1) {
    throw new Error("Could not find the artifact in the reader log");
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
    throw new Error("Could not parse the reader's check from the reader log");
  }
  const [, sha256, size] = check.split(" ");
  // The size the reader states decides: a read that lost or repeated lines
  // is incomplete, never too large.
  if (Number(size) > MAX_JOB_OUTPUT_BYTES) {
    throw new JobOutputTooLarge(
      `The compile job's artifact is over ${MAX_JOB_OUTPUT_BYTES} bytes`,
    );
  }
  const artifact = decodeArtifact(artifactLines, Number(size));
  if (createHash("sha256").update(artifact).digest("hex") !== sha256) {
    throw new Error("The artifact differs from what the reader wrote");
  }
  return artifact;
};
