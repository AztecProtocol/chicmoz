import { describe, expect, it } from "vitest";
import { epochCloseOf, proofLagShort, proofLagText } from "./proof-lag";

const close = { endTimestamp: 1_795_000_000_000, slotDuration: 72 };
const at = (seconds: number) => close.endTimestamp + seconds * 1000;

describe("proofLagText", () => {
  it.each([
    [at(132), "2m 12s after close · 1 slot"],
    [at(0), "0s after close · 0 slots"],
    // Whole slots truncate toward zero: a second early is no slot early.
    [at(-1), "1s before close · 0 slots"],
    [at(-73), "1m 13s before close · 1 slot"],
    [at(3 * 3600 + 144), "3h 2m after close · 152 slots"],
    [null, "—"],
    [undefined, "—"],
  ])("gives %j as %j", (timestamp, text) => {
    expect(proofLagText(timestamp, close).replace("\u00a0", " ")).toBe(text);
  });
});

describe("proofLagShort", () => {
  it.each([
    [at(132), "+2m 12s"],
    [at(0), "+0s"],
    [at(-40), "−40s"],
    [null, "—"],
  ])("gives %j as %j", (timestamp, text) => {
    expect(proofLagShort(timestamp, close)).toBe(text);
  });
});

describe("epochCloseOf", () => {
  it("is null unless the API gives both the close and the slot length", () => {
    expect(epochCloseOf(close)).toEqual(close);
    expect(epochCloseOf({ endTimestamp: close.endTimestamp })).toBeNull();
    expect(epochCloseOf({})).toBeNull();
  });
});
