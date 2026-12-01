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

// The latest list, newest first: its head is the tip.
const Seen = ({ listed }: { listed: string[] }) => {
  const { at, arrived } = useFirstSeenAt(listed[0], listed);
  return <>{`${at}${arrived ? " arrived" : ""}`}</>;
};

vi.useFakeTimers();
afterAll(() => {
  vi.useRealTimers();
});

/** What a newly mounted hook gives for each list in turn, one second apart. */
const seenFor = (...lists: string[][]) => {
  kept.set = false;
  return lists.map((listed, i) => {
    vi.setSystemTime((i + 1) * 1_000);
    return renderToStaticMarkup(<Seen listed={listed} />);
  });
};

describe("useFirstSeenAt", () => {
  it("keeps the time a hash was first rendered while it stays, and takes a new time for a new hash, which arrived", () => {
    expect(
      seenFor(["0xaa"], ["0xaa"], ["0xbb", "0xaa"], ["0xbb", "0xaa"]),
    ).toEqual(["1000", "1000", "3000 arrived", "3000 arrived"]);
  });

  it("keeps the time when the tip moves back to a block an earlier list held, or comes back after a list without one", () => {
    expect([
      seenFor(
        ["0x101", "0x100", "0x99"],
        ["0x100", "0x99", "0x98"],
        ["0x101", "0x100", "0x99"],
      ),
      seenFor(["0xaa"], [], ["0xaa"]),
    ]).toEqual([
      ["1000", "1000", "1000"],
      ["1000", "1000", "1000"],
    ]);
  });

  it("does not call the first hash after none an arrival", () => {
    expect(seenFor([], ["0xaa"])).toEqual(["1000", "2000"]);
  });

  it("takes a new time for a new hash at a height already listed", () => {
    // 0x101b replaces 0x101a at the same height after a prune.
    expect(
      seenFor(["0x100"], ["0x101a", "0x100"], ["0x101b", "0x100"]),
    ).toEqual(["1000", "2000 arrived", "3000 arrived"]);
  });
});
