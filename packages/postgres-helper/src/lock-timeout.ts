/* eslint-disable no-console */

const LOCK_TIMEOUT = "10s";

/** Lock timeouts after which the migrate run fails. */
export const MAX_LOCK_TIMEOUTS = 12;

/**
 * The migrator's connection `options`. pg reads PGOPTIONS only while `options`
 * is unset, so it is kept here, before ours: the last `-c lock_timeout` wins,
 * and PGOPTIONS cannot lift the bound, not even with 0.
 */
export const migratorOptions = (pgOptions = process.env.PGOPTIONS): string =>
  [pgOptions, `-c lock_timeout=${LOCK_TIMEOUT}`].filter(Boolean).join(" ");

const hasCode = (e: unknown, code: string): boolean =>
  typeof e === "object" && e !== null && "code" in e && e.code === code;

/** Postgres `lock_not_available`: here, a lock wait passed `lock_timeout`. */
export const isLockTimeout = (e: unknown): boolean => hasCode(e, "55P03");

/**
 * The backOff `retry` predicate for one migrate run. A refused connection is
 * retried until backOff's own attempt limit, a lock timeout until the
 * MAX_LOCK_TIMEOUTS-th; any other error fails the run.
 */
export const migrationRetry = (numOfAttempts: number) => {
  let lockTimeouts = 0;
  return (e: unknown, attempt: number): boolean => {
    if (isLockTimeout(e)) {
      lockTimeouts += 1;
      const retrying = lockTimeouts < MAX_LOCK_TIMEOUTS;
      console.log(
        `🔒 Attempt ${attempt}: a lock wait passed lock_timeout; the transaction rolled back and nothing was applied. Lock timeout ${lockTimeouts} of ${MAX_LOCK_TIMEOUTS}, ${
          retrying ? "retrying" : "giving up"
        }.`,
      );
      return retrying;
    }
    if (hasCode(e, "ECONNREFUSED")) {
      console.log(`Retrying attempt ${attempt} of ${numOfAttempts}...`);
      return true;
    }
    console.error(e);
    return false;
  };
};
