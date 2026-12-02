import { type EventHandler } from "@chicmoz-pkg/message-bus";
import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { deliver } from "@chicmoz/test-harness";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

const { chainInfo } = chainInfoEvent;
// What ethereum-listener republishes: aztec-listener's chain info with the
// rollup's L1 reads added.
const withEpochDuration = (epochDuration: unknown) => ({
  chainInfo: { ...chainInfo, epochDuration },
});
const ROLLUP_CHANGES: [string, typeof chainInfo][] = [
  [
    "the rollup address",
    {
      ...chainInfo,
      l1ContractAddresses: {
        ...chainInfo.l1ContractAddresses,
        rollupAddress: `0x${"ee".repeat(20)}`,
      },
    },
  ],
  [
    "the rollup version",
    { ...chainInfo, rollupVersion: chainInfo.rollupVersion + 1n },
  ],
];

describe("the rollup's epoch duration in the chain info", () => {
  let api: ExplorerApiForTest;
  let fromAztecListener: EventHandler;
  let fromEthereumListener: EventHandler;
  let getChainRevision: () => Promise<string>;
  let truncate: () => Promise<void>;
  let reset: () => Promise<void>;

  let storedInfo: () => Promise<{
    epochDuration?: number;
    slotDuration?: number;
    genesisTime?: number;
  } | null>;
  const stored = async () => (await storedInfo())?.epochDuration;

  const send = (handler: EventHandler, message: unknown) =>
    deliver(handler, message as ChicmozMessageBusPayload);
  /** The epoch duration `act` leaves stored, and whether it bumped the revision. */
  const after = async (act: () => Promise<void>) => {
    const before = await getChainRevision();
    await act();
    return {
      epochDuration: await stored(),
      bumped: (await getChainRevision()) !== before,
    };
  };

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    ({ chainInfoHandler: fromAztecListener } = await import(
      "../../src/events/received/on-chain-info.js"
    ));
    ({ stakingAssetInfoHandler: fromEthereumListener } = await import(
      "../../src/events/received/on-staking-asset-info.js"
    ));
    ({ getChainRevision } = await import(
      "../../src/svcs/cache/chain-revision.js"
    ));
    const { getL2ChainInfo } = await import(
      "../../src/svcs/database/controllers/l2/chain-info/get.js"
    );
    // Not through /l2/info: its cache expires by time, not by revision.
    storedInfo = () => getL2ChainInfo("SANDBOX");
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l2ChainInfoTable } = await import(
      "../../src/svcs/database/schema/l2/chain-info.js"
    );
    const { l2RollupVersionObservationTable } = await import(
      "../../src/svcs/database/schema/l2/rollup-version-observation.js"
    );
    truncate = async () => {
      await getDb().execute(
        sql`TRUNCATE ${l2ChainInfoTable}, ${l2RollupVersionObservationTable}`,
      );
    };
    reset = async () => {
      await truncate();
      await send(fromEthereumListener, withEpochDuration(32));
    };
  });

  beforeEach(async () => {
    await reset();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("is stored and served, and a change of it bumps the chain revision", async () => {
    const res = await api.request.get("/l2/info");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ epochDuration: 32 });
    expect(
      await after(() => send(fromEthereumListener, withEpochDuration(48))),
    ).toEqual({ epochDuration: 48, bumped: true });
    expect(
      await after(() => send(fromEthereumListener, withEpochDuration(48))),
    ).toEqual({ epochDuration: 48, bumped: false });
  });

  it("is kept when a chain info message without it arrives", async () => {
    expect(await after(() => send(fromAztecListener, chainInfoEvent))).toEqual(
      { epochDuration: 32, bumped: false },
    );
  });

  it.each(ROLLUP_CHANGES)(
    "is cleared when %s changes and the message carries none",
    async (_what, changed) => {
      expect(
        await after(() => send(fromAztecListener, { chainInfo: changed })),
      ).toEqual({ epochDuration: undefined, bumped: true });
    },
  );

  // Cached block reads show L1 data only under the stored rollup.
  it.each(ROLLUP_CHANGES)(
    "is kept, and the chain revision bumped, when %s changes and the message carries the same one",
    async (_what, changed) => {
      expect(
        await after(() =>
          send(fromEthereumListener, {
            chainInfo: { ...changed, epochDuration: 32 },
          }),
        ),
      ).toEqual({ epochDuration: 32, bumped: true });
    },
  );

  it("bumps the chain revision when the first row arrives without it", async () => {
    await truncate();
    expect(await after(() => send(fromAztecListener, chainInfoEvent))).toEqual(
      { epochDuration: undefined, bumped: true },
    );
  });

  it.each([0, -32, 1.5, 2 ** 31, "32"])(
    "is kept when the message carries %j, which the column cannot hold",
    async (invalid) => {
      expect(
        await after(() =>
          send(fromEthereumListener, withEpochDuration(invalid)),
        ),
      ).toEqual({ epochDuration: 32, bumped: false });
    },
  );

  describe("and its slot timing, as a pair under the same rule", () => {
    const TIMING = { slotDuration: 36, genesisTime: 1_700_000_000 };
    const withTiming = (timing: Record<string, unknown>) => ({
      chainInfo: { ...chainInfo, epochDuration: 32, ...timing },
    });
    /** The slot timing `act` leaves stored, and whether it bumped the revision. */
    const timingAfter = async (act: () => Promise<void>) => {
      const before = await getChainRevision();
      await act();
      const info = await storedInfo();
      return {
        slotDuration: info?.slotDuration,
        genesisTime: info?.genesisTime,
        bumped: (await getChainRevision()) !== before,
      };
    };

    it("is stored; its first arrival and a change of either value bump the chain revision once; a message without both keeps it", async () => {
      expect(
        await timingAfter(() =>
          send(fromEthereumListener, withTiming(TIMING)),
        ),
      ).toEqual({ ...TIMING, bumped: true });
      expect(
        await timingAfter(() =>
          send(fromEthereumListener, withTiming(TIMING)),
        ),
      ).toEqual({ ...TIMING, bumped: false });
      expect(
        await timingAfter(() => send(fromAztecListener, chainInfoEvent)),
      ).toEqual({ ...TIMING, bumped: false });
      expect(
        await timingAfter(() =>
          send(fromEthereumListener, withTiming({ slotDuration: 72 })),
        ),
      ).toEqual({ ...TIMING, bumped: false });
      expect(
        await timingAfter(() =>
          send(
            fromEthereumListener,
            withTiming({ ...TIMING, genesisTime: 1_700_000_001 }),
          ),
        ),
      ).toEqual({ ...TIMING, genesisTime: 1_700_000_001, bumped: true });
    });

    it.each([
      ["the genesis time", "the slot duration omitted", { genesisTime: 1_700_000_002 }],
      ["the genesis time", "the slot duration invalid", { slotDuration: 0, genesisTime: 1_700_000_002 }],
      ["the slot duration", "the genesis time invalid", { slotDuration: 72, genesisTime: -1 }],
    ])(
      "keeps both values, and the chain revision, when a message changes %s with %s",
      async (_changed, _other, timing) => {
        await send(fromEthereumListener, withTiming(TIMING));
        expect(
          await timingAfter(() => send(fromEthereumListener, withTiming(timing))),
        ).toEqual({ ...TIMING, bumped: false });
      },
    );

    it.each([[{ slotDuration: 36 }], [{ genesisTime: 1_700_000_000 }]])(
      "writes neither value when the first row arrives with only %j",
      async (timing) => {
        await truncate();
        expect(
          await timingAfter(() => send(fromEthereumListener, withTiming(timing))),
        ).toEqual({
          slotDuration: undefined,
          genesisTime: undefined,
          bumped: true,
        });
      },
    );

    it.each(ROLLUP_CHANGES)(
      "is cleared, both values, when %s changes and the message carries none",
      async (_what, changed) => {
        await send(fromEthereumListener, withTiming(TIMING));
        expect(
          await timingAfter(() => send(fromAztecListener, { chainInfo: changed })),
        ).toEqual({
          slotDuration: undefined,
          genesisTime: undefined,
          bumped: true,
        });
      },
    );

    it.each([
      ["slotDuration", 0],
      ["slotDuration", 2 ** 31],
      ["slotDuration", "36"],
      ["genesisTime", -1],
      ["genesisTime", 1.5],
      ["genesisTime", 2 ** 53],
    ])(
      "is kept when the message carries a %s of %j, which its column or field cannot hold",
      async (field, invalid) => {
        await send(fromEthereumListener, withTiming(TIMING));
        expect(
          await timingAfter(() =>
            send(fromEthereumListener, withTiming({ ...TIMING, [field]: invalid })),
          ),
        ).toEqual({ ...TIMING, bumped: false });
      },
    );
  });
});
