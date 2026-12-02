import { describe, expect, it } from "vitest";
import { balanceChangeOverDay } from "./balance-change";

const NOW = Date.UTC(2026, 11, 2, 12);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (timestamp: number, balance: bigint) => ({ timestamp, balance });

describe("balanceChangeOverDay", () => {
  it("takes the snapshot taken exactly 24 hours ago as the balance a day ago", () => {
    const history = [
      at(NOW - DAY - 1, 300n),
      at(NOW - DAY, 100n),
      at(NOW - MINUTE, 40n),
    ];

    expect(balanceChangeOverDay(history, history[2], NOW)).toEqual({
      delta: -60n,
      since: NOW - DAY,
      fullDay: true,
    });
  });

  it("with one snapshot: no change over the time it covers; nothing under a minute old, ahead of the clock, or for another balance", () => {
    const changeOf = (snapshot: ReturnType<typeof at>, shown = snapshot) =>
      balanceChangeOverDay([snapshot], shown, NOW);

    expect([
      changeOf(at(NOW - 2 * DAY, 50n)),
      changeOf(at(NOW - 90 * MINUTE, 50n)),
      changeOf(at(NOW - MINUTE / 2, 50n)),
      changeOf(at(NOW + MINUTE, 50n)),
      changeOf(at(NOW - 90 * MINUTE, 50n), at(NOW - MINUTE, 60n)),
    ]).toEqual([
      { delta: 0n, since: NOW - DAY, fullDay: true },
      { delta: 0n, since: NOW - 90 * MINUTE, fullDay: false },
      undefined,
      undefined,
      undefined,
    ]);
  });
});
