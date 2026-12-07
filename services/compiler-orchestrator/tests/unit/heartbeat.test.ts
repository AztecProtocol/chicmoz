import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whileHeartbeating } from "../../src/svcs/message-bus/heartbeat.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("whileHeartbeating", () => {
  it("returns the work's value once a heartbeat it outlived settles, and never overlaps a slow heartbeat", async () => {
    const call = Promise.withResolvers<void>();
    const heartbeat = vi.fn(() => call.promise);
    const work = Promise.withResolvers<string>();
    let settled = false;
    const running = whileHeartbeating(heartbeat, () => work.promise);
    void running.then(
      () => (settled = true),
      () => (settled = true),
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    work.resolve("launched");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(false);

    call.reject(new Error("member lost its partition"));
    await expect(running).resolves.toBe("launched");
    expect(heartbeat).toHaveBeenCalledTimes(1);
  });

  it("throws a failed heartbeat's error, even a synchronous throw, in place of the work's rejection", async () => {
    const lost = new Error("member lost its partition");
    const heartbeat = vi.fn((): Promise<void> => {
      throw lost;
    });
    const running = whileHeartbeating(
      heartbeat,
      (signal) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("work stopped")),
          );
        }),
    );
    const rejected = expect(running).rejects.toBe(lost);

    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(heartbeat).toHaveBeenCalledTimes(1);
  });

  it("throws the work's own error when every heartbeat succeeded", async () => {
    const heartbeat = vi.fn(() => Promise.resolve());
    const work = Promise.withResolvers<never>();
    const failed = new Error("clone failed");
    const running = whileHeartbeating(heartbeat, () => work.promise);
    const rejected = expect(running).rejects.toBe(failed);

    await vi.advanceTimersByTimeAsync(10_000);
    work.reject(failed);
    await rejected;
    expect(heartbeat).toHaveBeenCalled();
  });
});
