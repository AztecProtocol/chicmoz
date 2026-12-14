import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseQueueCancelReason,
  queueCancelReason,
  secondsWaitingToRun,
} from "../../src/svcs/job-manager/backends/queue-wait.js";

const MINUTE = 60_000;
const createdAt = Date.UTC(2026, 0, 1, 12);

describe("secondsWaitingToRun", () => {
  it("counts the time since submission that no attempt spent running", () => {
    expect(secondsWaitingToRun({ createdAt }, createdAt + 30 * MINUTE, 0)).toBe(
      1800,
    );
    // Re-queued after an attempt that ran 2 minutes: the wait before it,
    // starting included, and the wait since both count.
    expect(
      secondsWaitingToRun(
        {
          createdAt,
          attempts: [
            {
              startedAt: createdAt + 29 * MINUTE,
              stoppedAt: createdAt + 31 * MINUTE,
            },
          ],
        },
        createdAt + 32 * MINUTE,
        0,
      ),
    ).toBe(1800);
    // An attempt stopped before it ran, or with no stop time, ran for no time.
    expect(
      secondsWaitingToRun(
        {
          createdAt,
          attempts: [
            { stoppedAt: createdAt + MINUTE },
            { startedAt: createdAt + 2 * MINUTE },
            { startedAt: createdAt + 4 * MINUTE, stoppedAt: createdAt },
          ],
        },
        createdAt + 10 * MINUTE,
        0,
      ),
    ).toBe(600);
  });

  it("dates a job Batch gives no submission time from its launch, and counts no time before either", () => {
    expect(secondsWaitingToRun({}, createdAt + 5 * MINUTE, createdAt)).toBe(
      300,
    );
    expect(secondsWaitingToRun({ createdAt }, createdAt - 5_000, 0)).toBe(0);
  });
});

describe("JOB_QUEUE_TIMEOUT_SECONDS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const parsed = async (value: string) => {
    vi.stubEnv("JOB_QUEUE_TIMEOUT_SECONDS", value);
    vi.resetModules();
    return (await import("../../src/environment.js")).JOB_QUEUE_TIMEOUT_SECONDS;
  };

  it("is 1800 when empty, else the positive whole number given", async () => {
    expect(await parsed("")).toBe(1800);
    expect(await parsed("45")).toBe(45);
  });

  it.each(["0", "-60", "1.5", "half an hour"])(
    "refuses %s at start",
    async (value) => {
      await expect(parsed(value)).rejects.toThrow();
    },
  );
});

describe("the queue cancellation reason", () => {
  const requestedAt = new Date(Date.UTC(2026, 0, 1, 12, 30));
  const reason = queueCancelReason(1800, requestedAt);

  it("reads back the wait and the request time it was written with, within Batch's 1024 characters", () => {
    expect(reason).toBe(
      "Cancelled by the compile orchestrator after 1800 s waiting to run; requested at 2026-01-01T12:30:00.000Z",
    );
    expect(reason.length).toBeLessThanOrEqual(1024);
    expect(parseQueueCancelReason(reason)).toEqual({
      seconds: 1800,
      requestedAt,
    });
    expect(parseQueueCancelReason(`Batch: ${reason}`)).toEqual({
      seconds: 1800,
      requestedAt,
    });
  });

  it.each([
    ["no reason", undefined],
    ["another party's cancellation", "Cancelled by an operator"],
    ["a timeout", "Job attempt duration exceeded timeout"],
    ["no wait", reason.replace("1800 s", "0 s")],
    ["an impossible time", reason.replace("12:30", "25:30")],
    ["an impossible day", reason.replace("01-01", "02-31")],
  ])("reads %s as none of its own", (_, other) => {
    expect(parseQueueCancelReason(other)).toBeUndefined();
  });
});
