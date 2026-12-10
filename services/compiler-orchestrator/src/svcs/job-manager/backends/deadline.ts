// One log read of a finished job on either backend (on Batch, its description
// and every page): bounded in time, so the log turn passes to the next job.
export const LOG_READ_DEADLINE_MS = 2 * 60_000;

export class DeadlinePassed extends Error {}

/**
 * Runs `read` with a signal that aborts after `ms`, and rejects with
 * DeadlinePassed then even if `read` has not settled: the AWS SDK awaits
 * credentials without the signal, and the Kubernetes client takes none.
 */
export const withDeadline = async <T>(
  ms: number,
  what: string,
  read: (abortSignal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new DeadlinePassed(`${what} took over ${ms} ms`));
      deadline.abort();
    }, ms);
  });
  try {
    // The race also observes a late rejection of a read it cut off.
    return await Promise.race([read(deadline.signal), passed]);
  } finally {
    clearTimeout(timer);
  }
};
