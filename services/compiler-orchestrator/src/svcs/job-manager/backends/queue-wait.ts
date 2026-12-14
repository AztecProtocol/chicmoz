import { type JobDetail, type JobStatus } from "@aws-sdk/client-batch";

/** The statuses of a Batch job waiting to run: the ones CancelJob cancels. */
export const WAITING_TO_RUN: JobStatus[] = ["SUBMITTED", "PENDING", "RUNNABLE"];

/**
 * Seconds since `job` was submitted that none of its attempts spent running,
 * at `now`: its waits in the queue, its starts and the time between attempts.
 * Read from Batch alone, so a restart does not reset it; a job Batch gives no
 * submission time is dated from `launchedAt`.
 */
export const secondsWaitingToRun = (
  job: Pick<JobDetail, "createdAt" | "attempts">,
  now: number,
  launchedAt: number,
): number => {
  const ran = (job.attempts ?? []).reduce(
    (total, { startedAt, stoppedAt }) =>
      startedAt === undefined || stoppedAt === undefined
        ? total
        : total + Math.max(0, stoppedAt - startedAt),
    0,
  );
  return Math.max(0, now - (job.createdAt ?? launchedAt) - ran) / 1000;
};

export type QueueCancel = {
  /** The wait after which the job was cancelled, as the setting was then. */
  seconds: number;
  requestedAt: Date;
};

/** The reason CancelJob is given, which DescribeJobs returns as the job's status reason. */
export const queueCancelReason = (seconds: number, requestedAt: Date): string =>
  `Cancelled by the compile orchestrator after ${seconds} s waiting to run; requested at ${requestedAt.toISOString()}`;

const QUEUE_CANCEL_REASON =
  /Cancelled by the compile orchestrator after (\d+) s waiting to run; requested at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)/;

/** What a status reason holding a queueCancelReason says, or undefined for any other. */
export const parseQueueCancelReason = (
  reason: string | undefined,
): QueueCancel | undefined => {
  const match = reason === undefined ? null : QUEUE_CANCEL_REASON.exec(reason);
  if (!match) {
    return undefined;
  }
  const seconds = Number(match[1]);
  const requestedAt = new Date(match[2]);
  // Date rolls an impossible day over (31 February is 3 March) and refuses an
  // impossible hour; only a time that writes back the same is read.
  return Number.isSafeInteger(seconds) &&
    seconds > 0 &&
    !Number.isNaN(requestedAt.getTime()) &&
    requestedAt.toISOString() === match[2]
    ? { seconds, requestedAt }
    : undefined;
};
