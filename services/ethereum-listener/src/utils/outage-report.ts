import { logger } from "../logger.js";

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * Log lines for a run of failures of `subject`: one when the first fails, then
 * at most one per `reportIntervalMs` while they keep failing, and one at the
 * first success after them, with the number of failures since the last line.
 */
export const createOutageReport = ({
  subject,
  reportIntervalMs = 60_000,
}: {
  subject: string;
  reportIntervalMs?: number;
}) => {
  let outage:
    | { since: number; reportedAt: number; unreported: number }
    | undefined;
  return {
    /** Counts one failure; `reason` is already redacted. */
    failed: (reason: string, next: string) => {
      const now = Date.now();
      if (!outage) {
        outage = { since: now, reportedAt: now, unreported: 0 };
        logger.error(`${subject} failed (${reason}); ${next}`);
      } else if (now - outage.reportedAt >= reportIntervalMs) {
        logger.error(
          `${subject} still failing after ${seconds(now - outage.since)} (last: ${reason}); failures since the last report: ${outage.unreported + 1}; ${next}`,
        );
        outage.reportedAt = now;
        outage.unreported = 0;
      } else {
        outage.unreported++;
      }
    },
    succeeded: () => {
      if (!outage) {
        return;
      }
      logger.info(
        `${subject} recovered after ${seconds(Date.now() - outage.since)}; failures since the last report: ${outage.unreported}`,
      );
      outage = undefined;
    },
  };
};
