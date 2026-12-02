/* eslint-disable no-console */

const LOCK_TIMEOUT = "10s";

/** Lock failures (timeouts and deadlocks together) after which the migrate run fails. */
export const MAX_LOCK_FAILURES = 12;

/**
 * The migrator's connection `options`. pg reads PGOPTIONS only while `options`
 * is unset, so it is kept here, before ours: the last `-c lock_timeout` wins,
 * and PGOPTIONS cannot lift the bound, not even with 0.
 */
export const migratorOptions = (pgOptions: string | undefined): string =>
  [pgOptions, `-c lock_timeout=${LOCK_TIMEOUT}`].filter(Boolean).join(" ");

const hasCode = (e: unknown, code: string): boolean =>
  typeof e === "object" && e !== null && "code" in e && e.code === code;

/** Errors that end the statement's transaction and leave nothing of it applied. */
const LOCK_FAILURES: Record<string, string> = {
  "55P03": "a lock wait passed lock_timeout",
  "40P01": "a deadlock was detected",
};

/**
 * The backOff `retry` predicate for one migrate run. A refused connection is
 * retried until backOff's own attempt limit, a lock failure until the
 * MAX_LOCK_FAILURES-th or that limit; any other error fails the run.
 */
export const migrationRetry = (numOfAttempts: number) => {
  let lockFailures = 0;
  return (e: unknown, attempt: number): boolean => {
    const atLimit = attempt >= numOfAttempts;
    const lockFailure = Object.keys(LOCK_FAILURES).find((code) =>
      hasCode(e, code),
    );
    if (lockFailure !== undefined) {
      lockFailures += 1;
      const retrying = lockFailures < MAX_LOCK_FAILURES && !atLimit;
      console.log(
        `🔒 Attempt ${attempt} failed: ${LOCK_FAILURES[lockFailure]} (an open transaction rolls back). Lock failure ${lockFailures} of ${MAX_LOCK_FAILURES}, ${
          retrying ? "retrying" : "giving up"
        }.`,
      );
      return retrying;
    }
    if (hasCode(e, "ECONNREFUSED")) {
      console.log(
        atLimit
          ? `Connection refused on attempt ${attempt} of ${numOfAttempts}, giving up.`
          : `Retrying attempt ${attempt} of ${numOfAttempts}...`,
      );
      return !atLimit;
    }
    console.error(e);
    return false;
  };
};
