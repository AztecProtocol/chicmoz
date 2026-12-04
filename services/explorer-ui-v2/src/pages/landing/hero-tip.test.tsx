import { type UiBlockTable } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type BlockRhythm } from "~/lib/block-time";

// One mounted HeroTip: each useState call, in render order, keeps its value
// across renders as React keeps a mounted component's.
const kept = vi.hoisted(() => ({ slots: [] as unknown[], next: 0 }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useState: (initial: unknown) => {
    const slot = kept.next++;
    if (!(slot in kept.slots)) {
      kept.slots[slot] = typeof initial === "function" ? initial() : initial;
    }
    return [
      kept.slots[slot],
      (next: unknown) => {
        kept.slots[slot] =
          typeof next === "function" ? next(kept.slots[slot]) : next;
      },
    ];
  },
}));
vi.mock("~/hooks/use-reactive-time", () => ({
  useReactiveTime: () => Date.now(),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
}));

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { HeroTip } = await import("./hero-tip");

const NOW = 1_795_107_335_000;
vi.useFakeTimers({ now: NOW });
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  kept.slots = [];
});
// HeroTip above read its env at import; a test that imports it again stubs its own.
afterEach(() => {
  vi.unstubAllEnvs();
});

const RHYTHM: BlockRhythm = { slotMs: 72_000, blocksPerSlot: 3, exact: false };

// A block carries the start of a slot it is seen before.
const block = (height: number): UiBlockTable => ({
  blockHash: `0x${height.toString(16).padStart(64, "0")}`,
  height: BigInt(height),
  checkpointNumber: null,
  timestamp: NOW + 60_000,
  txEffectsLength: 0,
  nativeStatus: "proposed",
  orphan: false,
});

/**
 * The latest-block clock as rendered at `at`, with `latest` the latest block
 * and `answers` the list's latest answer times, each rendered in turn (by
 * default, a poll ago and now); `rhythm` null: not known.
 */
const clockAt = (
  at: number,
  latest: UiBlockTable,
  rhythm: BlockRhythm | null = RHYTHM,
  answers: readonly number[] = [at - 10_000, at],
) => {
  vi.setSystemTime(at);
  let html = "";
  for (const observedAt of answers) {
    kept.next = 0;
    html = renderToStaticMarkup(
      <HeroTip
        chainInfo={undefined}
        rhythm={rhythm ?? undefined}
        observedAt={observedAt}
        finalizedBlock={undefined}
        latestBlock={latest}
        listedHashes={[latest.blockHash]}
        provenBlock={undefined}
      />,
    );
  }
  const clock = html.slice(html.indexOf('class="block-clock"'));
  const textOf = (className: string) =>
    clock.match(new RegExp(`class="${className}[^"]*"[^>]*>([^<]*)`))?.[1];
  return {
    label: textOf("kicker clock-label"),
    count: textOf("clock-num"),
    fresh: clock.includes('class="clock-num fresh"'),
    state: clock.match(/class="clock-state ?([^"]*)"[^>]*>([^<]*)/)?.slice(1),
    bar: clock.match(/style="width:([^"]*)"/)?.[1],
    rhythm: textOf("clock-rhythm"),
  };
};

describe("HeroTip's latest-block clock", () => {
  it("reads longer than usual from one and a half slots and no new block seen from three, its bar held full past one slot", () => {
    clockAt(NOW, block(12));
    const seen = NOW + 1_000;
    const { label, rhythm } = clockAt(seen, block(13));
    const at = (ms: number) => {
      const { state, bar } = clockAt(seen + ms, block(13));
      return [...(state ?? []), bar];
    };

    expect([label, rhythm]).toEqual([
      "Since last block",
      "about 3 blocks per 72 s slot",
    ]);
    // 83 s: a slot and a poll, a gap the chain shows in normal cycles.
    expect([
      at(36_000),
      at(83_000),
      at(107_999),
      at(108_000),
      at(215_999),
      at(216_000),
    ]).toEqual([
      ["", "", "50%"],
      ["", "", "100%"],
      ["", "", "100%"],
      ["quiet", "longer than usual", "100%"],
      ["quiet", "longer than usual", "100%"],
      ["stalled", "no new block seen", "100%"],
    ]);
  });

  it("waits for the next block on the block the page loaded with, showing no state until three slots pass", () => {
    const at = (ms: number) => {
      const { label, state } = clockAt(NOW + ms, block(12));
      return [label, ...(state ?? [])];
    };

    expect([at(0), at(150_000), at(216_000)]).toEqual([
      ["Waiting for the next block", "", ""],
      ["Waiting for the next block", "", ""],
      ["Waiting for the next block", "stalled", "no new block seen"],
    ]);
  });

  it("shows no state past three slots after four minutes without an answer, nor on the first answer after, and warns on the second", () => {
    clockAt(NOW, block(12));
    const seen = NOW + 1_000;
    clockAt(seen, block(13));
    // The first answer after the gap may be to a request sent before it.
    const woke = seen + 240_000;

    expect([
      clockAt(woke, block(13), RHYTHM, [seen]).state,
      clockAt(woke, block(13), RHYTHM, [woke]).state,
      clockAt(woke + 10_000, block(13), RHYTHM, [woke + 10_000]).state,
    ]).toEqual([
      ["", ""],
      ["", ""],
      ["stalled", "no new block seen"],
    ]);
  });

  it("warns with the latest answer 22 s old and 22 s after the one before it, not 22.001 s", () => {
    clockAt(NOW, block(12));
    const seen = NOW + 1_000;
    clockAt(seen, block(13));
    const at = seen + 300_000;
    const stateAt = (ms: number, answers: readonly number[]) =>
      clockAt(at + ms, block(13), RHYTHM, answers).state?.[0];

    expect([
      stateAt(0, [at - 32_000, at - 22_000]),
      stateAt(1, [at - 22_000]),
      stateAt(100_000, [at + 78_000, at + 100_000]),
      stateAt(200_000, [at + 177_999, at + 200_000]),
    ]).toEqual(["stalled", "", "stalled", ""]);
  });

  it("counts without a slot bar, a state or a rhythm line while the rhythm is unknown", () => {
    clockAt(NOW, block(12), null);
    clockAt(NOW + 1_000, block(13), null);

    expect(clockAt(NOW + 600_000, block(13), null)).toEqual({
      label: "Since last block",
      count: "9:59",
      fresh: true,
      state: ["", ""],
      bar: undefined,
      rhythm: undefined,
    });
  });

  it("runs on a build whose version the deployment list marks archived", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
    vi.stubEnv("VITE_NETWORK_VERSION", "v5");
    vi.stubEnv(
      "VITE_CHICMOZ_ALL_UI_URLS",
      "Sandbox|https://v5.sandbox.example.test|v5|archived",
    );
    const { HeroTip: ArchivedListedHeroTip } = await import("./hero-tip");
    kept.next = 0;
    const html = renderToStaticMarkup(
      <ArchivedListedHeroTip
        chainInfo={undefined}
        rhythm={RHYTHM}
        observedAt={NOW}
        finalizedBlock={undefined}
        latestBlock={block(12)}
        listedHashes={[block(12).blockHash]}
        provenBlock={undefined}
      />,
    );

    expect(html).toContain("Latest block<em>● live</em>");
    expect(html).toContain('<div class="block-clock">');
  });
});
