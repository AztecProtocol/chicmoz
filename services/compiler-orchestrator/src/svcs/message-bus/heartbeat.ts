import { type Heartbeat } from "@chicmoz-pkg/message-bus";

// Finer than KafkaJS's heartbeat interval (3 s), which decides how often a
// call reaches the broker; the calls in between resolve locally.
const HEARTBEAT_TICK_MS = 1_000;

/**
 * Runs `work` while calling `heartbeat` every second, one call at a time, so
 * the consumer keeps its group membership for as long as `work` takes.
 *
 * A failed heartbeat stops the calls and aborts `work`'s signal. This settles
 * once `work` has settled and no call is in flight. It fulfils with `work`'s
 * value even after a failed heartbeat: whether the offset of completed work is
 * committed is left to KafkaJS's heartbeat after the handler and to the
 * broker. Otherwise it rejects with the failed heartbeat's error, or with
 * `work`'s when no heartbeat failed.
 */
export const whileHeartbeating = async <T>(
  heartbeat: Heartbeat,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const membershipLost = new AbortController();
  // Once a call fails it stays here, settled, so no further call is made.
  let inFlight: Promise<void> | undefined;
  const ticker = setInterval(() => {
    // Through `then`, a heartbeat that throws instead of rejecting fails too.
    inFlight ??= Promise.resolve()
      .then(heartbeat)
      .then(
        () => {
          inFlight = undefined;
        },
        (error: unknown) => {
          membershipLost.abort(error);
        },
      );
  }, HEARTBEAT_TICK_MS);

  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await work(membershipLost.signal) };
  } catch (error) {
    outcome = { error };
  }
  clearInterval(ticker);
  await inFlight;
  if ("value" in outcome) {
    return outcome.value;
  }
  membershipLost.signal.throwIfAborted();
  throw outcome.error;
};
