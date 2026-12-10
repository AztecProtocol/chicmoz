/** Upper bounds on a request's git ref and sub-path. The sub-path and the
 * Aztec version travel in an AWS Batch job's container overrides, which Batch
 * caps at 8192 characters; the job-spec test proves the overrides fit at these
 * bounds. */
export const MAX_GIT_REF_LENGTH = 255;
export const MAX_SUB_PATH_LENGTH = 1024;

/** An Aztec version names the compiler image's tag once its leading `v` is
 * dropped, so it must follow Docker's tag grammar (at most 128 characters). */
export const isValidAztecVersion = (version: string): boolean =>
  /^\w[\w.-]{0,127}$/.test(version.replace(/^v/, ""));

/**
 * Validate that a git ref (branch, tag, commit hash) is safe.
 * Allows alphanumeric, '.', '-', '_', '/' (for branch names like feature/foo).
 */
export const isValidGitRef = (ref: string): boolean =>
  ref.length <= MAX_GIT_REF_LENGTH &&
  /^[\w.\-/]+$/.test(ref) &&
  !ref.includes("..") &&
  !ref.startsWith("-");

/**
 * Validate that a sub-path within a repository is safe.
 * Allows alphanumeric, '.', '-', '_', '/' (no '..' to prevent traversal).
 */
export const isValidSubPath = (subPath: string): boolean =>
  subPath.length <= MAX_SUB_PATH_LENGTH &&
  /^[\w.\-/]+$/.test(subPath) &&
  !subPath.includes("..");
