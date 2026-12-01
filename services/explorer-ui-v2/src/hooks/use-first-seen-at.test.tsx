import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";

// One component's state, kept across renders as React keeps a mounted one's.
const kept = vi.hoisted(() => ({ value: undefined as unknown, set: false }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useState: (initial: unknown) => {
    if (!kept.set) {
      kept.value = typeof initial === "function" ? initial() : initial;
      kept.set = true;
    }
    return [
      kept.value,
      (next: unknown) => {
        kept.value = next;
      },
    ];
  },
}));

const { useFirstSeenAt } = await import("./use-first-seen-at");

const Seen = ({ hash }: { hash: string }) => <>{useFirstSeenAt(hash)}</>;

vi.useFakeTimers();
afterAll(() => {
  vi.useRealTimers();
});

const renderAt = (now: number, hash: string) => {
  vi.setSystemTime(now);
  return renderToStaticMarkup(<Seen hash={hash} />);
};

describe("useFirstSeenAt", () => {
  it("keeps the time a hash was first rendered while it stays, and takes a new time for a new hash", () => {
    expect([
      renderAt(1_000, "0xaa"),
      renderAt(6_000, "0xaa"),
      renderAt(9_000, "0xbb"),
      renderAt(14_000, "0xbb"),
    ]).toEqual(["1000", "1000", "9000", "9000"]);
  });
});
