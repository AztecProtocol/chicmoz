import {
  type L1L2ValidatorEvent,
  type L1ValidatorUpdateEvent,
} from "@chicmoz-pkg/message-registry";
import { L1L2ValidatorStatus } from "@chicmoz-pkg/types";
import { deliver } from "@chicmoz/test-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

// The displayed state is a full outer join of two sources compared with a
// third, the upserts decide which read and roll call survive, and the frames
// cross the bus as BSON: only Postgres and the real handlers show it.

const MINUTE = 60_000;
const STAKE = "200000000000000000000000";
const SLASHED_STAKE = "190000000000000000000000";
const WITHDRAWER = `0x${"57".repeat(20)}`;
const RECIPIENT = `0x${"9e".repeat(20)}`;
const UNLOCK = Date.UTC(2027, 0, 1);
/** Before the API applies anything, as a listener reads before it publishes. */
const T = Date.now() - 30 * MINUTE;

let nextAddress = 0;
/** A fresh address in mixed case, as viem writes them. */
const fresh = () => `0xaBcDeF${(nextAddress++).toString(16).padStart(34, "0")}`;

type Status = L1L2ValidatorStatus;
const { NONE, VALIDATING, ZOMBIE, EXITING } = L1L2ValidatorStatus;

/** An envelope roll call; `height` undefined is a listener before it. */
const rollCall = (
  rollupAddress: string,
  observedAt: number,
  height: number | undefined,
  listed: [attester: string, stake?: string][],
): L1L2ValidatorEvent => ({
  rollupAddress,
  observedAt,
  ...(height === undefined ? {} : { l1BlockNumber: String(height) }),
  validators: listed.map(([attester, stake = STAKE]) => ({
    rollupAddress,
    attester,
    withdrawer: WITHDRAWER,
    proposer: WITHDRAWER,
    stake,
    status: VALIDATING,
    firstSeenAt: observedAt,
    latestSeenChangeAt: observedAt,
  })),
});

const read = (
  rollupAddress: string,
  attester: string,
  observedAt: number,
  height: number,
  status: Status,
  stake = status === VALIDATING ? STAKE : "0",
): L1ValidatorUpdateEvent => ({
  rollupAddress,
  attester,
  observedAt,
  l1BlockNumber: String(height),
  status: status as L1ValidatorUpdateEvent["status"],
  effectiveBalance: stake,
  withdrawer: WITHDRAWER,
  exit:
    status === ZOMBIE || status === EXITING
      ? {
          amount: SLASHED_STAKE,
          exitableAt: UNLOCK,
          recipientOrWithdrawer: status === EXITING ? RECIPIENT : WITHDRAWER,
          isRecipient: status === EXITING,
        }
      : null,
});

describe("validator state from L1 reads and roll calls", () => {
  let api: ExplorerApiForTest;
  let controllers: typeof import("../../src/svcs/database/controllers/index.js");
  let schema: typeof import("../../src/svcs/database/schema/l1/l2-validator.js");

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    controllers = await import("../../src/svcs/database/controllers/index.js");
    schema = await import("../../src/svcs/database/schema/l1/l2-validator.js");
  });

  afterAll(async () => {
    await api?.close();
  });

  const deliverRollCall = async (frame: unknown) => {
    const { l1L2ValidatorHandler } = await import(
      "../../src/events/received/on-l1-l2-validator.js"
    );
    await deliver(l1L2ValidatorHandler, frame as L1L2ValidatorEvent);
  };
  const deliverRead = async (frame: unknown) => {
    const { l1ValidatorUpdateHandler } = await import(
      "../../src/events/received/on-l1-validator-update.js"
    );
    await deliver(l1ValidatorUpdateHandler, frame as L1ValidatorUpdateEvent);
  };

  /** What the API serves for the attester on the rollup, without the fields no case varies. */
  const shown = async (attester: string, rollupAddress: string) => {
    const state = await controllers.l1.getL1L2Validator(
      attester,
      rollupAddress,
    );
    return (
      state && {
        status: state.status,
        stake: state.stake.toString(),
        statusSource: state.statusSource,
        statusAsOf: state.statusAsOf && {
          observedAt: state.statusAsOf.observedAt,
          l1BlockNumber: state.statusAsOf.l1BlockNumber?.toString(),
        },
        exit: state.exit && {
          amount: state.exit.amount.toString(),
          isRecipient: state.exit.isRecipient,
        },
      }
    );
  };

  const asOf = (observedAt: number, height?: number) => ({
    observedAt,
    l1BlockNumber: height === undefined ? undefined : String(height),
  });
  const fromRollCall = (
    status: Status,
    stake: string,
    observedAt: number,
    height?: number,
  ) => ({
    status,
    stake,
    statusSource: status === EXITING ? "rollCallInferred" : "rollCall",
    statusAsOf: asOf(observedAt, height),
    exit: undefined,
  });
  const fromRead = (status: Status, observedAt: number, height: number) => ({
    status,
    stake: status === VALIDATING ? STAKE : "0",
    statusSource: "l1Read",
    statusAsOf: asOf(observedAt, height),
    exit:
      status === ZOMBIE || status === EXITING
        ? { amount: SLASHED_STAKE, isRecipient: status === EXITING }
        : undefined,
  });

  const readRow = async (rollupAddress: string, attester: string) => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { and, eq } = await import("drizzle-orm");
    const t = schema.l1L2ValidatorL1ReadTable;
    const [row] = await getDb()
      .select({
        firstObservedAt: t.firstObservedAt,
        observedAt: t.observedAt,
        l1BlockNumber: t.l1BlockNumber,
        status: t.status,
      })
      .from(t)
      .where(
        and(
          eq(t.rollupAddress, rollupAddress.toLowerCase()),
          eq(t.attesterAddress, attester.toLowerCase()),
        ),
      );
    return row;
  };

  const rollCallRow = async (rollupAddress: string) => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { eq } = await import("drizzle-orm");
    const t = schema.l1L2ValidatorRollCallTable;
    const [row] = await getDb()
      .select({
        observedAt: t.observedAt,
        l1BlockNumber: t.l1BlockNumber,
        l1BlockObservedAt: t.l1BlockObservedAt,
      })
      .from(t)
      .where(eq(t.rollupAddress, rollupAddress.toLowerCase()));
    return row;
  };

  const rowCounts = async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { count } = await import("drizzle-orm");
    return Promise.all(
      [
        schema.l1L2ValidatorL1ReadTable,
        schema.l1L2ValidatorRollCallTable,
        schema.l1L2ValidatorTable,
        schema.l1L2ValidatorStatusTable,
      ].map(async (table) => {
        const [{ rows }] = await getDb().select({ rows: count() }).from(table);
        return rows;
      }),
    );
  };

  // Catches a read replaced by one it must not outrank: delivered again, at
  // a lower height, or at the same height read earlier.
  it("keeps the read at the highest height, the later one at an equal height, and its first time", async () => {
    const [rollup, attester] = [fresh(), fresh()];
    await deliverRead(read(rollup, attester, T, 100, VALIDATING));
    await deliverRead(read(rollup, attester, T + 2000, 101, ZOMBIE));
    const replaced = await readRow(rollup, attester);
    for (const frame of [
      read(rollup, attester, T + 2000, 101, ZOMBIE),
      read(rollup, attester, T + 5000, 99, NONE),
      read(rollup, attester, T + 1000, 101, NONE),
    ]) {
      await deliverRead(frame);
    }
    const kept = await readRow(rollup, attester);
    await deliverRead(read(rollup, attester, T + 3000, 101, EXITING));

    expect([replaced, kept, await readRow(rollup, attester)]).toEqual([
      {
        firstObservedAt: T,
        observedAt: T + 2000,
        l1BlockNumber: 101n,
        status: ZOMBIE,
      },
      {
        firstObservedAt: T,
        observedAt: T + 2000,
        l1BlockNumber: 101n,
        status: ZOMBIE,
      },
      {
        firstObservedAt: T,
        observedAt: T + 3000,
        l1BlockNumber: 101n,
        status: EXITING,
      },
    ]);
  });

  type Case = {
    name: string;
    /** Applied in order, all before or all after `reads`. */
    rollCalls: (L1L2ValidatorEvent | (() => Promise<void>))[];
    reads: L1ValidatorUpdateEvent[];
    check: () => Promise<void>;
  };

  // Each builds its own rollups and attesters.
  const CASES: (() => Case)[] = [
    () => {
      const [rollup, a] = [fresh(), fresh()];
      return {
        name: "a read at a height above the roll call's is shown",
        rollCalls: [rollCall(rollup, T, 100, [[a]])],
        reads: [read(rollup, a, T + 1000, 101, ZOMBIE)],
        check: async () =>
          expect(await shown(a, rollup)).toEqual(
            fromRead(ZOMBIE, T + 1000, 101),
          ),
      };
    },
    () => {
      const [rollup, a] = [fresh(), fresh()];
      return {
        name: "a newer roll call that lists the validator is shown over the read",
        rollCalls: [rollCall(rollup, T + 2000, 102, [[a, SLASHED_STAKE]])],
        reads: [read(rollup, a, T + 1000, 101, VALIDATING)],
        check: async () =>
          expect(await shown(a, rollup)).toEqual(
            fromRollCall(VALIDATING, SLASHED_STAKE, T + 2000, 102),
          ),
      };
    },
    () => {
      const [rollup, a] = [fresh(), fresh()];
      return {
        // The read's clock is behind the roll call that listed A.
        name: "a ZOMBIE read below a newer roll call that omits the validator is shown, whatever its clock",
        rollCalls: [
          rollCall(rollup, T, 100, [[a]]),
          rollCall(rollup, T + 10_000, 110, []),
        ],
        reads: [read(rollup, a, T - 5000, 105, ZOMBIE)],
        check: async () =>
          expect(await shown(a, rollup)).toEqual(
            fromRead(ZOMBIE, T - 5000, 105),
          ),
      };
    },
    () => {
      const [rollup, a, b] = [fresh(), fresh(), fresh()];
      return {
        name: "a VALIDATING read alone, below a roll call that omits it, is shown as inferred EXITING with stake 0, also in the totals",
        rollCalls: [rollCall(rollup, T + 2000, 102, [[b]])],
        reads: [read(rollup, a, T + 1000, 101, VALIDATING)],
        check: async () => {
          expect(await shown(a, rollup)).toEqual(
            fromRollCall(EXITING, "0", T + 2000, 102),
          );
          const totals = await controllers.l1.getValidatorTotals(rollup);
          expect(totals).toMatchObject({
            total: 2,
            validating: 1,
            nonValidating: 1,
            statusCounts: { VALIDATING: 1, EXITING: 1 },
            stakeByStatus: { VALIDATING: BigInt(STAKE), EXITING: 0n },
            rollCall: { observedAt: T + 2000, l1BlockNumber: 102n },
          });
        },
      };
    },
    () => {
      const [rollup, a, b] = [fresh(), fresh(), fresh()];
      return {
        name: "a NONE read alone, below a roll call, is shown",
        rollCalls: [rollCall(rollup, T + 2000, 102, [[b]])],
        reads: [read(rollup, a, T + 1000, 101, NONE)],
        check: async () =>
          expect(await shown(a, rollup)).toEqual(fromRead(NONE, T + 1000, 101)),
      };
    },
    () => {
      const [older, current, a] = [fresh(), fresh(), fresh()];
      return {
        name: "a read on another rollup leaves this rollup's state",
        rollCalls: [rollCall(current, T, 100, [[a]])],
        reads: [read(older, a, T + 1000, 101, ZOMBIE)],
        check: async () => {
          expect(await shown(a, current)).toEqual(
            fromRollCall(VALIDATING, STAKE, T, 100),
          );
          expect(await shown(a, older)).toEqual(
            fromRead(ZOMBIE, T + 1000, 101),
          );
        },
      };
    },
    () => {
      const [older, current, a, b] = [fresh(), fresh(), fresh(), fresh()];
      return {
        name: "an attester moved to the current rollup with no event is shown from its read there before a roll call there lists it",
        rollCalls: [
          rollCall(older, T, 100, [[a]]),
          rollCall(current, T, 100, [[b]]),
        ],
        reads: [read(current, a, T + 1000, 101, VALIDATING)],
        check: async () => {
          expect(await shown(a, current)).toEqual(
            fromRead(VALIDATING, T + 1000, 101),
          );
          // Served lowercase, from the read: its history, stored in the
          // roll call's case, must still be found.
          const served = await controllers.l1.getL1L2Validator(a, current);
          expect(served?.attester).toBe(a.toLowerCase());
          const history = await controllers.l1.getL1L2ValidatorHistory(
            served!.attester,
          );
          expect(history).toContainEqual([new Date(T), "rollupAddress", older]);
        },
      };
    },
    () => {
      const [rollup, a, b] = [fresh(), fresh(), fresh()];
      const stored = async () => {
        // Rows of a roll call applied before its rollup had a roll-call row.
        const { getDb } = await import("@chicmoz-pkg/postgres-helper");
        await getDb()
          .insert(schema.l1L2ValidatorTable)
          .values([a, b].map((attester) => ({ attester, firstSeenAt: T })));
        const rows = <V extends object>(value: V) =>
          [a, b].map((attesterAddress) => ({
            attesterAddress,
            timestamp: T,
            ...value,
          }));
        await getDb()
          .insert(schema.l1L2ValidatorRollupAddress)
          .values(rows({ rollupAddress: rollup }));
        await getDb()
          .insert(schema.l1L2ValidatorStakeTable)
          .values(rows({ stake: STAKE }));
        await getDb()
          .insert(schema.l1L2ValidatorStatusTable)
          .values(rows({ status: VALIDATING }));
        await getDb()
          .insert(schema.l1L2ValidatorWithdrawerTable)
          .values(rows({ withdrawer: WITHDRAWER }));
        await getDb()
          .insert(schema.l1L2ValidatorProposerTable)
          .values(rows({ proposer: WITHDRAWER }));
      };
      return {
        name: "without a roll-call row, a read is shown when it is no older than the roll call's newest change",
        rollCalls: [stored],
        reads: [
          read(rollup, a, T + 1000, 101, ZOMBIE),
          read(rollup, b, T - 1000, 99, ZOMBIE),
        ],
        check: async () => {
          expect(await shown(a, rollup)).toEqual(
            fromRead(ZOMBIE, T + 1000, 101),
          );
          // Older than b's newest change, which no roll call inferred.
          expect((await shown(b, rollup))?.statusSource).toBe("rollCall");
        },
      };
    },
    () => {
      const [rollup, a, b] = [fresh(), fresh(), fresh()];
      return {
        name: "a roll call without a height keeps the stored height as a floor and also needs a read to be newer by its clock",
        rollCalls: [
          rollCall(rollup, T, 100, [[a], [b]]),
          rollCall(rollup, T + 10_000, undefined, [[a, SLASHED_STAKE], [b]]),
        ],
        reads: [
          read(rollup, a, T + 5000, 105, VALIDATING),
          read(rollup, b, T + 11_000, 99, ZOMBIE),
        ],
        check: async () => {
          expect(await shown(a, rollup)).toEqual(
            fromRollCall(VALIDATING, SLASHED_STAKE, T + 10_000),
          );
          // Newer by clock, below the floor.
          expect((await shown(b, rollup))?.statusSource).toBe("rollCall");
          // At the floor and newer by clock. VALIDATING and unlisted, so
          // only rule 1 shows it.
          const c = fresh();
          await deliverRead(read(rollup, c, T + 11_000, 100, VALIDATING));
          expect(await shown(c, rollup)).toEqual(
            fromRead(VALIDATING, T + 11_000, 100),
          );
        },
      };
    },
    () => {
      const [rollup, a] = [fresh(), fresh()];
      return {
        name: "a roll call that changes no row but is at a higher height is shown over an older read",
        rollCalls: [
          rollCall(rollup, T, 100, [[a]]),
          rollCall(rollup, T + 10_000, 110, [[a]]),
        ],
        reads: [read(rollup, a, T + 5000, 105, VALIDATING, SLASHED_STAKE)],
        check: async () =>
          expect(await shown(a, rollup)).toEqual(
            fromRollCall(VALIDATING, STAKE, T + 10_000, 110),
          ),
      };
    },
    () => {
      const [rollup, a] = [fresh(), fresh()];
      return {
        // A second listener behind on L1, later by clock.
        name: "a roll call at a lower height leaves a read above the higher one shown",
        rollCalls: [
          rollCall(rollup, T, 100, [[a]]),
          rollCall(rollup, T + 2000, 99, [[a]]),
        ],
        reads: [read(rollup, a, T + 1000, 101, ZOMBIE)],
        check: async () =>
          expect(await shown(a, rollup)).toEqual(
            fromRead(ZOMBIE, T + 1000, 101),
          ),
      };
    },
    () => {
      const rollup = fresh();
      const listed = [fresh(), fresh()];
      const none = [fresh(), fresh(), fresh()];
      return {
        name: "the list filters NONE and pages the composed rows, and the totals count them",
        rollCalls: [
          rollCall(
            rollup,
            T,
            100,
            listed.map((a) => [a]),
          ),
        ],
        reads: none.map((a, i) =>
          read(rollup, a, T + 1000 * (i + 1), 101, NONE),
        ),
        check: async () => {
          const page = await controllers.l1.getAllL1L2Validators(NONE, {
            rollupAddress: rollup,
            limit: 2,
            offset: 1,
          });
          // Stake 0 each: newest first seen first.
          expect(page?.map(({ attester }) => attester)).toEqual([
            none[1].toLowerCase(),
            none[0].toLowerCase(),
          ]);
          const all = await controllers.l1.getAllL1L2Validators(undefined, {
            rollupAddress: rollup,
          });
          expect(all?.map(({ status }) => status)).toEqual([
            VALIDATING,
            VALIDATING,
            NONE,
            NONE,
            NONE,
          ]);
          expect(await controllers.l1.getValidatorTotals(rollup)).toMatchObject(
            {
              total: 5,
              validating: 2,
              nonValidating: 3,
              statusCounts: { VALIDATING: 2, NONE: 3 },
            },
          );
        },
      };
    },
  ];

  const apply = async (step: Case["rollCalls"][number]) =>
    typeof step === "function" ? step() : deliverRollCall(step);

  // Catches a displayed state that depends on which of a read and a roll
  // call arrived first, or that a rule of the combination gets wrong.
  describe.each(["after", "before"])(
    "reads delivered %s the roll calls",
    (order) => {
      it.each(CASES.map((build) => [build().name, build] as const))(
        "%s",
        async (_name, build) => {
          const c = build();
          if (order === "before") {
            for (const frame of c.reads) {
              await deliverRead(frame);
            }
          }
          for (const step of c.rollCalls) {
            await apply(step);
          }
          if (order === "after") {
            for (const frame of c.reads) {
              await deliverRead(frame);
            }
          }
          await c.check();
        },
      );
    },
  );

  // Catches a roll-call row moved by a roll call at a lower height, one that
  // depends on the order two listeners' roll calls arrive in, and one cleared
  // by a listener that sends no height.
  it("records each rollup's roll call at the highest height, and a newer one without a height", async () => {
    const [rollup, swapped, legacyRollup, a, b] = [
      fresh(),
      fresh(),
      fresh(),
      fresh(),
      fresh(),
    ];
    await deliverRollCall(rollCall(rollup, T, 100, [[a]]));
    await deliverRollCall(rollCall(rollup, T + 2000, 99, [[a]]));
    const afterLower = await rollCallRow(rollup);
    await deliverRollCall(rollCall(swapped, T + 2000, 99, [[b]]));
    await deliverRollCall(rollCall(swapped, T, 100, [[b]]));
    await deliverRollCall(rollCall(rollup, T + 5000, undefined, [[a]]));
    const afterHeightless = await rollCallRow(rollup);
    await deliverRollCall(rollCall(rollup, T + 3000, 101, [[a]]));
    // A listener before the envelope: validators only.
    await deliverRollCall({
      validators: rollCall(legacyRollup, T, undefined, [[fresh()]]).validators,
    });

    expect([
      afterLower,
      await rollCallRow(swapped),
      afterHeightless,
      await rollCallRow(rollup),
      await rollCallRow(legacyRollup),
    ]).toEqual([
      { observedAt: T, l1BlockNumber: 100n, l1BlockObservedAt: T },
      { observedAt: T, l1BlockNumber: 100n, l1BlockObservedAt: T },
      { observedAt: T + 5000, l1BlockNumber: 100n, l1BlockObservedAt: T },
      // Higher, but older than the roll call without a height.
      {
        observedAt: T + 5000,
        l1BlockNumber: 101n,
        l1BlockObservedAt: T + 3000,
      },
      { observedAt: T, l1BlockNumber: null, l1BlockObservedAt: null },
    ]);
  });

  describe("a frame it cannot apply", () => {
    const rollup = fresh();
    const attester = fresh();
    const valid = read(rollup, attester, T, 100, ZOMBIE);
    const BEYOND_BIGINT = (2n ** 63n).toString();
    const exit = valid.exit!;

    // Each, applied, would add a read or a roll-call row.
    it.each<[string, () => Promise<void>]>([
      [
        "a read without an attester",
        () => deliverRead({ ...valid, attester: undefined }),
      ],
      [
        "a read with a balance of 10^77",
        () => deliverRead({ ...valid, effectiveBalance: `1${"0".repeat(77)}` }),
      ],
      [
        "a read with an exit amount of 10^77",
        () =>
          deliverRead({
            ...valid,
            exit: { ...exit, amount: `1${"0".repeat(77)}` },
          }),
      ],
      [
        "a read at a height beyond a bigint",
        () => deliverRead({ ...valid, l1BlockNumber: BEYOND_BIGINT }),
      ],
      [
        "a roll call at a height beyond a bigint",
        () =>
          deliverRollCall({
            ...rollCall(rollup, T, undefined, [[attester]]),
            l1BlockNumber: BEYOND_BIGINT,
          }),
      ],
      // `BigInt` throws on these, so a check that converts before it rejects
      // throws, and the frame comes back forever.
      [
        "a read at a height in exponent notation",
        () => deliverRead({ ...valid, l1BlockNumber: "1e3" }),
      ],
      [
        "a roll call at a height that is not a number",
        () =>
          deliverRollCall({
            ...rollCall(rollup, T, undefined, [[attester]]),
            l1BlockNumber: "abc",
          }),
      ],
      [
        "a VALIDATING read with an exit",
        () => deliverRead({ ...valid, status: VALIDATING }),
      ],
      [
        "an EXITING read without an exit",
        () => deliverRead({ ...valid, status: EXITING, exit: null }),
      ],
      [
        "an EXITING read whose exit has no recipient",
        () => deliverRead({ ...valid, status: EXITING }),
      ],
      [
        "a read whose exit unlocks at a time no Date can hold",
        () =>
          deliverRead({ ...valid, exit: { ...exit, exitableAt: 8.64e15 + 1 } }),
      ],
      [
        "a read dated 61 minutes ahead",
        () => deliverRead({ ...valid, observedAt: Date.now() + 61 * MINUTE }),
      ],
    ])("%s: writes nothing and resolves", async (_case, send) => {
      const before = await rowCounts();
      await expect(send()).resolves.toBeUndefined();
      expect(await rowCounts()).toEqual(before);
    });

    it("applies a read dated 59 minutes ahead", async () => {
      await deliverRead({ ...valid, observedAt: Date.now() + 59 * MINUTE });
      expect((await readRow(rollup, attester))?.status).toBe(ZOMBIE);
    });
  });

  // Catches a field the routes drop or cannot serialize: heights and amounts
  // are bigints until the JSON.
  it("serves the source, the read's time and height, the exit and the roll call through the routes", async () => {
    const { chainInfoHandler } = await import(
      "../../src/events/received/on-chain-info.js"
    );
    await deliver(chainInfoHandler, chainInfoEvent);
    const current = chainInfoEvent.chainInfo.l1ContractAddresses.rollupAddress;
    const [a, b] = [fresh(), fresh()];
    await deliverRollCall(rollCall(current, T, 100, [[a], [b]]));
    await deliverRead(read(current, a, T + 1000, 101, EXITING));

    const single = await api.request.get(`/l1/l2-validators/${a}`);
    const list = await api.request.get("/l1/l2-validators?limit=10");
    const totals = await api.request.get("/l1/l2-validators/totals");

    const served = {
      attester: a,
      status: EXITING,
      stake: "0",
      statusSource: "l1Read",
      statusAsOf: { observedAt: T + 1000, l1BlockNumber: "101" },
      exit: {
        amount: SLASHED_STAKE,
        exitableAt: UNLOCK,
        recipientOrWithdrawer: RECIPIENT,
        isRecipient: true,
      },
    };
    expect([single.status, single.body]).toEqual([
      200,
      expect.objectContaining(served),
    ]);
    expect(list.body).toEqual(
      expect.arrayContaining([expect.objectContaining(served)]),
    );
    expect(totals.body).toMatchObject({
      total: 2,
      statusCounts: { VALIDATING: 1, EXITING: 1 },
      rollCall: { observedAt: T, l1BlockNumber: "100" },
    });
  });
});
