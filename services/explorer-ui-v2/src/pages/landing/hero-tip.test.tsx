import { type UiBlockTable } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { HeroTip } = await import("./hero-tip");
const { blockTimeSeconds } = await import("~/lib/block-time");

const NOW = 1_795_107_335_000;
vi.useFakeTimers({ now: NOW });
afterAll(() => {
  vi.useRealTimers();
});

const block = (height: number, timestamp: number): UiBlockTable => ({
  blockHash: `0x${height.toString(16).padStart(64, "0")}`,
  height: BigInt(height),
  checkpointNumber: null,
  timestamp,
  txEffectsLength: 0,
  nativeStatus: "proposed",
  orphan: false,
});

/** The countdown's seconds and its target, as shown. */
const countdown = (latest: UiBlockTable) => {
  const text = renderToStaticMarkup(
    <HeroTip
      chainInfo={undefined}
      blockSeconds={39}
      finalizedBlock={undefined}
      latestBlock={latest}
      provenBlock={undefined}
    />,
  ).replace(/<[^>]+>/g, " ");
  return {
    seconds: text.match(/([\d.]+) s /)?.[1],
    target: text.match(/target (\d+)s/)?.[1],
    overdue: text.includes("overdue"),
  };
};

// A block is built in the slot before the one its checkpoint targets and
// carries that slot's start as its timestamp, so it is seen before it.
describe("HeroTip's next-block countdown", () => {
  it("counts down from the target when the newest block's timestamp is still ahead", () => {
    expect(countdown(block(12, NOW + 61_000))).toEqual({
      seconds: "39.0",
      target: "39",
      overdue: false,
    });
  });

  it("counts from the block's timestamp once it has passed, so a stalled chain shows overdue", () => {
    expect(countdown(block(12, NOW - 50_000))).toEqual({
      seconds: "11.0",
      target: "39",
      overdue: true,
    });
  });
});

describe("blockTimeSeconds", () => {
  it("is the mean time per block of the recent blocks, whose checkpoints share a timestamp, else the all-time mean", () => {
    const slot = 72_000;
    const recent = Array.from({ length: 18 }, (_, i) =>
      block(18 - i, NOW - Math.floor(i / 6) * slot),
    );

    expect(blockTimeSeconds(recent, "39000")).toBe(12);
    expect(blockTimeSeconds(recent.slice(0, 6), "39000")).toBe(39);
  });
});
