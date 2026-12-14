// One log read of a finished job on either backend (on Batch, its description
// and every page): bounded in time, so the log turn passes to the next job.
export const LOG_READ_DEADLINE_MS = 2 * 60_000;

// Each read a backend makes of its platform's API, one request at a time.
export const REQUEST_DEADLINE_MS = 30_000;

export class DeadlinePassed extends Error {}

/** Resolves after `ms`, or rejects with `signal`'s reason once it aborts. */
export const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Runs `read` with a signal that aborts after `ms` or when `signal` does, and
 * rejects then even if `read` has not settled: the AWS SDK awaits credentials
 * without the signal, and the Kubernetes client takes none.
 */
export const withDeadline = async <T>(
  ms: number,
  what: string,
  read: (abortSignal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const passed = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new DeadlinePassed(`${what} took over ${ms} ms`));
      deadline.abort();
    }, ms);
    onAbort = () => {
      reject(signal?.reason);
      deadline.abort();
    };
    signal?.addEventListener("abort", onAbort);
  });
  try {
    // The race also observes a late rejection of a read it cut off.
    return await Promise.race([read(deadline.signal), passed]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal?.removeEventListener("abort", onAbort);
    }
  }
};
