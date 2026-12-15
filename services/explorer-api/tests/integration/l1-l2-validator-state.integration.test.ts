import { type L1L2ValidatorEvent } from "@chicmoz-pkg/message-registry";
import { L1L2ValidatorStatus } from "@chicmoz-pkg/types";
import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

// A validator's state is the newest row of each history table, a DISTINCT ON
// read in Postgres, and the handler's writes depend on the times it reads
// back: only a real database shows which state wins. No test delivers chain
// info: the handler needs none.

const address = (byte: string) => `0x${byte.repeat(20)}`;
const WITHDRAWER = address("b1");
const STAKE = "200000000000000000000000";
const RAISED_STAKE = "300000000000000000000000";
const MINUTE = 60_000;

type EventValidator = L1L2ValidatorEvent["validators"][number];

const validator = (
  rollupAddress: string,
  attester: string,
  seenAt: number,
  stake = STAKE,
): EventValidator => ({
  rollupAddress,
  attester,
  withdrawer: WITHDRAWER,
  proposer: WITHDRAWER,
  stake,
  status: L1L2ValidatorStatus.VALIDATING,
  firstSeenAt: seenAt,
  latestSeenChangeAt: seenAt,
});

const enveloped = (
  rollupAddress: string,
  observedAt: number,
  attesters: string[],
): L1L2ValidatorEvent => ({
  rollupAddress,
  observedAt,
  validators: attesters.map((attester) =>
    validator(rollupAddress, attester, observedAt),
  ),
});

/** When the listener read an event: before the API applies it, as in production. */
const readBefore = () => Date.now() - 60_000;

describe("the L1 validator handler", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  const deliverFrame = async (frame: unknown) => {
    const { l1L2ValidatorHandler } = await import(
      "../../src/events/received/on-l1-l2-validator.js"
    );
    // The bus hands the handler whatever was published.
    await deliver(l1L2ValidatorHandler, frame as L1L2ValidatorEvent);
  };

  /** Delivers a frame from a listener before the envelope: validators only. */
  const deliverEvent = (validators: EventValidator[]) =>
    deliverFrame({ validators });

  /** The validator's rollup, status and stake, as the API serves them on `rollupAddress`. */
  const newest = async (attester: string, rollupAddress: string) => {
    const { l1 } = await import("../../src/svcs/database/controllers/index.js");
    const stored = await l1.getL1L2Validator(attester, rollupAddress);
    return (
      stored && {
        rollupAddress: stored.rollupAddress,
        status: stored.status,
        stake: stored.stake.toString(),
      }
    );
  };

  const schema = () =>
    import("../../src/svcs/database/schema/l1/l2-validator.js");

  const statusRowsOf = async (attester: string) => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1L2ValidatorStatusTable: table } = await schema();
    const { asc, eq } = await import("drizzle-orm");
    return getDb()
      .select({ status: table.status, timestamp: table.timestamp })
      .from(table)
      .where(eq(table.attesterAddress, attester))
      .orderBy(asc(table.timestamp));
  };

  const stakeRowsOf = async (attester: string) => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1L2ValidatorStakeTable: table } = await schema();
    const { asc, eq } = await import("drizzle-orm");
    return getDb()
      .select({ stake: table.stake, timestamp: table.timestamp })
      .from(table)
      .where(eq(table.attesterAddress, attester))
      .orderBy(asc(table.timestamp));
  };

  const rowCounts = async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const tables = await schema();
    const { count } = await import("drizzle-orm");
    return Promise.all(
      [
        tables.l1L2ValidatorTable,
        tables.l1L2ValidatorRollupAddress,
        tables.l1L2ValidatorStakeTable,
        tables.l1L2ValidatorStatusTable,
        tables.l1L2ValidatorWithdrawerTable,
        tables.l1L2ValidatorProposerTable,
      ].map(async (table) => {
        const [{ rows }] = await getDb().select({ rows: count() }).from(table);
        return rows;
      }),
    );
  };

  const validating = (rollupAddress: string, stake = STAKE) => ({
    rollupAddress,
    status: L1L2ValidatorStatus.VALIDATING,
    stake,
  });
  const exiting = (rollupAddress: string) => ({
    rollupAddress,
    status: L1L2ValidatorStatus.EXITING,
    stake: "0",
  });

  it("marks a validator a newer snapshot of its rollup omits as exiting, at that snapshot's time", async () => {
    const rollup = address("c1");
    const [stays, leaves] = [address("a1"), address("a2")];
    const t = readBefore();

    await deliverEvent([
      validator(rollup, stays, t),
      validator(rollup, leaves, t),
    ]);
    await deliverEvent([validator(rollup, stays, t + 1000, RAISED_STAKE)]);

    expect([
      await newest(stays, rollup),
      await newest(leaves, rollup),
      await statusRowsOf(leaves),
    ]).toEqual([
      validating(rollup, RAISED_STAKE),
      exiting(rollup),
      [
        { status: L1L2ValidatorStatus.VALIDATING, timestamp: t },
        { status: L1L2ValidatorStatus.EXITING, timestamp: t + 1000 },
      ],
    ]);
  });

  it("moves a validator a new rollup lists without marking it exiting, and keeps it there against older and newer snapshots of the old rollup", async () => {
    const [oldRollup, newRollup] = [address("c2"), address("c3")];
    const [moves, staysBehind] = [address("a3"), address("b3")];
    const t = readBefore();
    const oldSnapshot = [
      validator(oldRollup, moves, t),
      validator(oldRollup, staysBehind, t),
    ];

    await deliverEvent(oldSnapshot);
    await deliverEvent([validator(newRollup, moves, t + 1000)]);
    await deliverEvent(oldSnapshot);
    // Read before the move and applied only now: the move is the newer change.
    await deliverEvent([
      validator(oldRollup, moves, t + 500, RAISED_STAKE),
      validator(oldRollup, staysBehind, t + 500),
    ]);
    await deliverEvent([validator(oldRollup, staysBehind, t + 2000)]);

    expect([
      await newest(moves, newRollup),
      await statusRowsOf(moves),
      await stakeRowsOf(moves),
      await newest(staysBehind, oldRollup),
    ]).toEqual([
      validating(newRollup),
      [{ status: L1L2ValidatorStatus.VALIDATING, timestamp: t }],
      [{ stake: STAKE, timestamp: t }],
      validating(oldRollup),
    ]);
  });

  it("keeps each validator as the newest snapshot listed it when older snapshots are applied after it", async () => {
    const rollup = address("c4");
    const [listedInAll, joined] = [address("a4"), address("a5")];
    const t = readBefore();
    const older = [validator(rollup, listedInAll, t)];
    const newer = [
      validator(rollup, listedInAll, t + 1000),
      validator(rollup, joined, t + 1000),
    ];

    // Both delivered again, as a batch whose offsets were not committed.
    for (const validators of [older, newer, older, newer]) {
      await deliverEvent(validators);
    }
    await deliverEvent([
      validator(rollup, listedInAll, t + 2000, RAISED_STAKE),
      validator(rollup, joined, t + 2000),
    ]);
    // Read between the two stored stakes, applied only now.
    await deliverEvent([
      validator(rollup, listedInAll, t + 1500),
      validator(rollup, joined, t + 1500),
    ]);

    expect([
      await statusRowsOf(joined),
      await stakeRowsOf(listedInAll),
    ]).toEqual([
      [{ status: L1L2ValidatorStatus.VALIDATING, timestamp: t + 1000 }],
      [
        { stake: STAKE, timestamp: t },
        { stake: RAISED_STAKE, timestamp: t + 2000 },
      ],
    ]);
  });

  it("shows a validator newer snapshots omit as exiting, once, when the listener's clock is ahead of the API's", async () => {
    const rollup = address("c5");
    const [stays, leaves] = [address("a6"), address("a7")];
    const ahead = Date.now() + 10 * MINUTE;

    await deliverEvent([
      validator(rollup, stays, ahead),
      validator(rollup, leaves, ahead),
    ]);
    await deliverEvent([validator(rollup, stays, ahead + 1000)]);
    await deliverEvent([validator(rollup, stays, ahead + 2000)]);

    expect([await newest(leaves, rollup), await statusRowsOf(leaves)]).toEqual([
      exiting(rollup),
      [
        { status: L1L2ValidatorStatus.VALIDATING, timestamp: ahead },
        { status: L1L2ValidatorStatus.EXITING, timestamp: ahead + 1000 },
      ],
    ]);
  });

  it("restores a validator marked exiting at the API's clock when a later snapshot lists it", async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { l1L2ValidatorStakeTable, l1L2ValidatorStatusTable } =
      await schema();
    const rollup = address("c6");
    const attester = address("a8");
    await deliverEvent([validator(rollup, attester, readBefore())]);
    // An exit the API inferred and stamped with its own clock.
    const markedAt = Date.now();
    await getDb().insert(l1L2ValidatorStatusTable).values({
      attesterAddress: attester,
      status: L1L2ValidatorStatus.EXITING,
      timestamp: markedAt,
    });
    await getDb()
      .insert(l1L2ValidatorStakeTable)
      .values({ attesterAddress: attester, stake: "0", timestamp: markedAt });

    await deliverEvent([validator(rollup, attester, markedAt + 1000)]);

    expect(await newest(attester, rollup)).toEqual(validating(rollup));
  });

  it("marks a validator exiting that sorts past the first thousand of its rollup", async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const tables = await schema();
    const rollup = address("c7");
    const t = readBefore();
    const attesters = Array.from(
      { length: 1001 },
      (_, i) => `0x${(0xd0000 + i).toString(16).padStart(40, "0")}`,
    );
    // The smallest stake: last by stake, the order of the list route.
    const leaves = attesters[1000];
    const stakeOf = (attester: string) => (attester === leaves ? "1" : STAKE);
    await getDb()
      .insert(tables.l1L2ValidatorTable)
      .values(attesters.map((attester) => ({ attester, firstSeenAt: t })));
    const history = <T extends object>(value: (attester: string) => T) =>
      attesters.map((attester) => ({
        attesterAddress: attester,
        timestamp: t,
        ...value(attester),
      }));
    await getDb()
      .insert(tables.l1L2ValidatorRollupAddress)
      .values(history(() => ({ rollupAddress: rollup })));
    await getDb()
      .insert(tables.l1L2ValidatorStakeTable)
      .values(history((attester) => ({ stake: stakeOf(attester) })));
    await getDb()
      .insert(tables.l1L2ValidatorStatusTable)
      .values(history(() => ({ status: L1L2ValidatorStatus.VALIDATING })));
    await getDb()
      .insert(tables.l1L2ValidatorWithdrawerTable)
      .values(history(() => ({ withdrawer: WITHDRAWER })));
    await getDb()
      .insert(tables.l1L2ValidatorProposerTable)
      .values(history(() => ({ proposer: WITHDRAWER })));

    await deliverEvent(
      attesters
        .slice(0, 1000)
        .map((attester) => validator(rollup, attester, t + 1000)),
    );

    expect(await newest(leaves, rollup)).toEqual(exiting(rollup));
  });

  describe("a frame it cannot apply", () => {
    const rollup = address("c8");
    const stored = address("a9");
    const fresh = address("ab");
    const t = readBefore();

    beforeAll(async () => {
      await deliverEvent([validator(rollup, stored, t)]);
    });

    // Each omits `stored`, and the listing ones list a validator not stored:
    // applied, any would add rows.
    it.each<[string, unknown]>([
      ["without validators, rollup or time", { validators: [] }],
      ["with validators that are not a list", { validators: {} }],
      [
        "with validators of two rollups",
        {
          validators: [
            validator(rollup, fresh, t + 1000),
            validator(address("c9"), address("ac"), t + 1000),
          ],
        },
      ],
      [
        "listing one attester twice, in two cases",
        {
          validators: [
            validator(rollup, `0x${"ad".repeat(20)}`, t + 1000),
            validator(rollup, `0x${"AD".repeat(20)}`, t + 1000),
          ],
        },
      ],
      [
        "with a validator without a time",
        {
          validators: [
            {
              ...validator(rollup, fresh, t + 1000),
              latestSeenChangeAt: undefined,
            },
          ],
        },
      ],
      ["with a negative time", { validators: [validator(rollup, fresh, -1)] }],
      [
        "with a time no Date can hold",
        {
          validators: [
            { ...validator(rollup, fresh, t + 1000), firstSeenAt: 8.64e15 + 1 },
          ],
        },
      ],
      [
        "with a stake that is not a number",
        { validators: [validator(rollup, fresh, t + 1000, "12a")] },
      ],
      [
        "with a stake of 10^77",
        {
          validators: [
            validator(rollup, fresh, t + 1000, `1${"0".repeat(77)}`),
          ],
        },
      ],
      [
        "with a rollup and no time",
        {
          rollupAddress: rollup,
          validators: [validator(rollup, fresh, t + 1000)],
        },
      ],
      [
        "with a time and no rollup",
        {
          observedAt: t + 1000,
          validators: [validator(rollup, fresh, t + 1000)],
        },
      ],
      [
        "naming a rollup its validators are not of",
        {
          rollupAddress: address("c9"),
          observedAt: t + 1000,
          validators: [validator(rollup, fresh, t + 1000)],
        },
      ],
      [
        "listing a validator at a time other than its own",
        {
          rollupAddress: rollup,
          observedAt: t + 1000,
          validators: [validator(rollup, fresh, t + 999)],
        },
      ],
    ])(
      "%s: writes nothing and resolves",
      async (_case, frame) => {
        const before = await rowCounts();

        await expect(deliverFrame(frame)).resolves.toBeUndefined();

        expect(await rowCounts()).toEqual(before);
      },
    );
  });

  it("marks the last validator of a rollup exiting at the time of the empty snapshot that names the rollup", async () => {
    const rollup = address("ca");
    const last = address("ae");
    const t = readBefore();

    await deliverFrame(enveloped(rollup, t, [last]));
    await deliverFrame(enveloped(rollup, t + 1000, []));

    expect([await newest(last, rollup), await statusRowsOf(last)]).toEqual([
      exiting(rollup),
      [
        { status: L1L2ValidatorStatus.VALIDATING, timestamp: t },
        { status: L1L2ValidatorStatus.EXITING, timestamp: t + 1000 },
      ],
    ]);
  });

  it("applies a snapshot dated up to an hour ahead of its clock, and logs a refusal and writes nothing for one dated further", async () => {
    const { logger } = await import("../../src/logger.js");
    const rollup = address("cb");
    const [applied, listed, ahead] = [
      address("af"),
      address("ba"),
      address("bc"),
    ];
    await deliverFrame(enveloped(rollup, Date.now() + 59 * MINUTE, [applied]));
    const before = await rowCounts();
    const error = vi.spyOn(logger, "error");

    try {
      // Each, applied, would add a validator or mark `applied` exiting.
      for (const frame of [
        enveloped(rollup, Date.now() + 61 * MINUTE, [listed]),
        enveloped(rollup, Date.now() + 61 * MINUTE, []),
        // A listener before the envelope: the frame's time is its latest,
        // neither its first nor its last.
        {
          validators: [
            validator(rollup, address("bb"), Date.now()),
            validator(rollup, ahead, Date.now() + 61 * MINUTE),
            validator(rollup, address("bd"), Date.now()),
          ],
        },
      ]) {
        await expect(deliverFrame(frame)).resolves.toBeUndefined();
      }

      expect([
        await newest(applied, rollup),
        await rowCounts(),
        error.mock.calls.map(([message]) =>
          String(message).startsWith(
            `L1 validator frame of rollup ${rollup} refused: dated `,
          ),
        ),
      ]).toEqual([validating(rollup), before, [true, true, true]]);
    } finally {
      error.mockRestore();
    }
  });
});
