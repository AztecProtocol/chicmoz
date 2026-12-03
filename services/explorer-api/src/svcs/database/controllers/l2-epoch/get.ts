import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  CHECKPOINT_PROOFS_MAX,
  EPOCH_CHECKPOINTS_MAX,
  MAX_DATE_MS,
  type ChicmozL1L2ProofVerified,
  type ChicmozL2CheckpointBlock,
  type ChicmozL2Epoch,
  chicmozL2EpochSchema,
} from "@chicmoz-pkg/types";
import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import {
  globalVariables,
  header,
  l2Block,
} from "../../schema/l2block/index.js";
import { canonicalNativeStatus, getTips } from "../l2/tips.js";
import {
  type CheckpointHead,
  checkpointRollupVersion,
  readCheckpointHeads,
  readCheckpointMembers,
  reportUntrusted,
  summaryOf,
  toCheckpointProof,
} from "../l2-checkpoint/get.js";
import {
  type DbReader,
  INT8_MAX,
  MAX_BLOCKS_PER_CHECKPOINT,
  MAX_CHECKPOINTS_PER_EPOCH,
  currentRollup,
} from "../l2-checkpoint/matched-block.js";
import {
  type ProofsAnchor,
  readCreditedProofs,
} from "../l2-checkpoint/proofs.js";

/** The rollup's slot length in seconds and the Unix second its slot 0 starts. */
export type SlotTiming = { slotDuration: number; genesisTime: bigint };

/**
 * The current rollup's epoch length, its slot timing (null unless both
 * values are stored for the version read), and the slot of the highest
 * canonical block of the version.
 */
export type EpochFrame = {
  epochDuration: number;
  slotTiming: SlotTiming | null;
  topSlot: bigint | null;
};

/** Null while the rollup's epoch length is not stored. */
export const readEpochFrame = async (
  dbTx: DbReader,
  version: number,
): Promise<EpochFrame | null> => {
  const {
    rows: [row],
  } = await dbTx.execute<{
    epoch_duration: number;
    slot_duration: number | null;
    genesis_time: string | null;
    top_slot: string | null;
  }>(sql`
    SELECT r.epoch_duration,
      -- A new version's blocks can arrive before its chain info.
      CASE WHEN r.rollup_version = ${version} THEN r.slot_duration END AS slot_duration,
      (CASE WHEN r.rollup_version = ${version} THEN r.genesis_time END)::text AS genesis_time,
      (
      SELECT tg.slot_number FROM ${l2Block} t
      CROSS JOIN LATERAL (SELECT h.id FROM ${header} h WHERE h.block_hash = t.hash LIMIT 1) th
      CROSS JOIN LATERAL (
        SELECT gv.slot_number FROM ${globalVariables} gv WHERE gv.header_id = th.id LIMIT 1
      ) tg
      WHERE t.version = ${version} AND t.orphan_timestamp IS NULL
      ORDER BY t.height DESC
      LIMIT 1
    )::text AS top_slot
    FROM ${currentRollup} r
    WHERE r.epoch_duration IS NOT NULL
  `);
  if (!row) {
    return null;
  }
  return {
    epochDuration: row.epoch_duration,
    slotTiming:
      row.slot_duration === null || row.genesis_time === null
        ? null
        : {
            slotDuration: row.slot_duration,
            genesisTime: BigInt(row.genesis_time),
          },
    topSlot: row.top_slot === null ? null : BigInt(row.top_slot),
  };
};

const minBigint = (a: bigint, b: bigint) => (a < b ? a : b);

/** The epoch's last slot, at most the int8 maximum. */
export const lastSlotOf = (epochNumber: bigint, epochDuration: number) => {
  const duration = BigInt(epochDuration);
  return minBigint(epochNumber * duration + duration - 1n, INT8_MAX);
};

/**
 * When the epoch's last slot ends, in Unix ms, whether or not it has a
 * block; null outside what a Date holds.
 */
export const endTimestampOf = (
  epochNumber: bigint,
  epochDuration: number,
  { slotDuration, genesisTime }: SlotTiming,
): number | null => {
  const ms =
    (genesisTime +
      (epochNumber + 1n) * BigInt(epochDuration) * BigInt(slotDuration)) *
    1000n;
  return ms >= 0n && ms <= BigInt(MAX_DATE_MS) ? Number(ms) : null;
};

/** `first + duration - 1` for an SQL bigint `first`, without an int8 overflow. */
const lastSlotSql = (first: SQL, epochDuration: number) =>
  sql`(least(${first}, ${INT8_MAX - BigInt(epochDuration - 1)}::bigint) + ${epochDuration - 1}::bigint)`;

/** A canonical block of `version` that carries a checkpoint number, for the global variables row `gv`. */
const labelledCanonical = (version: number) => sql`
  CROSS JOIN LATERAL (SELECT h.block_hash FROM ${header} h WHERE h.id = gv.header_id LIMIT 1) h
  CROSS JOIN LATERAL (
    SELECT l.checkpoint_number FROM ${l2Block} l
    WHERE l.hash = h.block_hash AND l.version = ${version} AND l.orphan_timestamp IS NULL
      AND l.checkpoint_number IS NOT NULL
    LIMIT 1
  ) b
`;

/**
 * The highest slot at or below `bound` in which a canonical block of
 * `version` carries a checkpoint number: a backward walk of the slot index
 * that passes over orphaned and unlabelled blocks.
 */
export const highestLabelledSlot = (version: number, bound: SQL) => sql`
  SELECT gv.slot_number FROM ${globalVariables} gv
  ${labelledCanonical(version)}
  WHERE gv.version = ${version} AND gv.slot_number <= ${bound}
  ORDER BY gv.slot_number DESC
  LIMIT 1
`;

// Eight numbers beyond an epoch's 32, and blocks for them: while each of up
// to eight checkpoints headed in other epochs, and each checkpoint headed in
// this one, labels at most 72 of its blocks, the foreign labels displace none
// of the epoch's own; more can. readEpochs keeps 32.
const EPOCH_NUMBERS_READ = MAX_CHECKPOINTS_PER_EPOCH + 8;
const EPOCH_BLOCKS_READ = EPOCH_NUMBERS_READ * MAX_BLOCKS_PER_CHECKPOINT;

/**
 * The numbers that canonical blocks of `version` carry in the slots of each
 * epoch `p.e` of the FROM item `epochs`, as a FROM item `q(n)`: per epoch the
 * lowest 40 of those its first 2880 such blocks by slot carry. The slot index
 * walk also passes over the epoch's orphaned and unlabelled rows, which no
 * limit bounds.
 */
const numbersInEpochs = (
  version: number,
  epochDuration: number,
  epochs: SQL,
) => {
  const first = sql`p.e * ${epochDuration}::bigint`;
  return sql`(
    SELECT DISTINCT c.n FROM ${epochs}
    CROSS JOIN LATERAL (
      SELECT DISTINCT s.n FROM (
        SELECT b.checkpoint_number AS n FROM ${globalVariables} gv
        ${labelledCanonical(version)}
        WHERE gv.version = ${version} AND gv.slot_number >= ${first}
          AND gv.slot_number <= ${lastSlotSql(first, epochDuration)}
        ORDER BY gv.slot_number
        LIMIT ${EPOCH_BLOCKS_READ}
      ) s
      ORDER BY s.n
      LIMIT ${EPOCH_NUMBERS_READ}
    ) c
  ) AS q(n)`;
};

export type EpochRead = {
  epochNumber: bigint;
  /** Lowest number first. */
  checkpoints: { head: CheckpointHead; blocks: ChicmozL2CheckpointBlock[] }[];
  proofs: ChicmozL1L2ProofVerified[];
  /** See CreditedProofs; its end is the epoch's last listed checkpoint. */
  fullProofTimestamp: number | null;
};

/**
 * The heads of each epoch's checkpoints by epoch of `epochNumbers`, lowest
 * number first: those whose head lies in its slots (the epoch their own
 * responses give), at most 32. Call with `epochNumber * epochDuration`
 * within int8 for each.
 */
const readEpochHeads = async (
  dbTx: DbReader,
  version: number,
  epochDuration: number,
  epochNumbers: readonly bigint[],
): Promise<Map<bigint, CheckpointHead[]>> => {
  const duration = BigInt(epochDuration);
  const heads = await readCheckpointHeads(
    dbTx,
    version,
    numbersInEpochs(
      version,
      epochDuration,
      sql`(VALUES ${sql.join(
        epochNumbers.map((e) => sql`(${e}::bigint)`),
        sql`, `,
      )}) AS p(e)`,
    ),
  );
  const headsOf = new Map<bigint, CheckpointHead[]>(
    epochNumbers.map((e) => [e, []]),
  );
  // Heads come highest number first.
  for (const head of [...heads].reverse()) {
    const ofEpoch = headsOf.get(BigInt(head.slot) / duration);
    if (ofEpoch && ofEpoch.length < EPOCH_CHECKPOINTS_MAX) {
      ofEpoch.push(head);
    }
  }
  return headsOf;
};

/**
 * Each epoch of `epochNumbers` that holds a checkpoint, in their order: its
 * checkpoints (see readEpochHeads) and the finalized proofs credited to
 * them. Call with `epochNumber * epochDuration` within int8 for each.
 */
export const readEpochs = async (
  dbTx: DbReader,
  version: number,
  epochDuration: number,
  epochNumbers: readonly bigint[],
): Promise<EpochRead[]> => {
  if (epochNumbers.length === 0) {
    return [];
  }
  const headsOf = await readEpochHeads(
    dbTx,
    version,
    epochDuration,
    epochNumbers,
  );
  const epochs = [...headsOf].filter(([, ofEpoch]) => ofEpoch.length > 0);
  const members = await readCheckpointMembers(
    dbTx,
    version,
    epochs.flatMap(([, ofEpoch]) => ofEpoch),
  );
  // A proof covers its epoch from the first checkpoint up to its end, so the
  // lowest checkpoint with a proposal is credited every proof any checkpoint
  // of the epoch is, before each list is cut to its first 256: the epoch lists
  // that checkpoint's proofs. This relies on the epoch's checkpoint numbers
  // spanning fewer than 32, the window in which a proof's end credits a
  // checkpoint.
  const anchored = epochs.flatMap(([, ofEpoch], i) => {
    const head = ofEpoch.find((h) => h.proposal !== null);
    const anchor: ProofsAnchor | null = head?.proposal
      ? {
          version,
          checkpointNumber: head.checkpointNumber,
          slot: head.slot,
          l1ContractAddress: head.proposal.l1ContractAddress,
          fullEnd: ofEpoch[ofEpoch.length - 1].checkpointNumber,
        }
      : null;
    return anchor ? [{ i, anchor }] : [];
  });
  const credited = await readCreditedProofs(
    dbTx,
    anchored.map(({ anchor }) => anchor),
    CHECKPOINT_PROOFS_MAX,
  );
  const proofsOf = new Map(anchored.map(({ i }, k) => [i, credited[k]]));
  return epochs.map(([epochNumber, ofEpoch], i) => ({
    epochNumber,
    checkpoints: ofEpoch.map((head) => ({
      head,
      blocks: members.get(head.checkpointNumber) ?? [],
    })),
    proofs: proofsOf.get(i)?.proofs ?? [],
    fullProofTimestamp: proofsOf.get(i)?.fullProofTimestamp ?? null,
  }));
};

/** The response for `read`, every `status` from `tips`. */
export const epochOf = (
  read: EpochRead,
  frame: EpochFrame,
  tips: Awaited<ReturnType<typeof getTips>>,
): ChicmozL2Epoch => {
  const checkpoints = read.checkpoints.map(({ head, blocks }) =>
    summaryOf(head, blocks, tips),
  );
  const blocks = read.checkpoints.flatMap((checkpoint) => checkpoint.blocks);
  const [firstCheckpoint] = checkpoints;
  const lastCheckpoint = checkpoints[checkpoints.length - 1];
  let [first] = blocks;
  let [last] = blocks;
  if (!firstCheckpoint || !lastCheckpoint || !first || !last) {
    throw new Error(`Epoch ${read.epochNumber}: no checkpoint block was read`);
  }
  for (const block of blocks) {
    first = block.height < first.height ? block : first;
    last = block.height > last.height ? block : last;
  }
  const lastSlot = lastSlotOf(read.epochNumber, frame.epochDuration);
  const ended = frame.topSlot !== null && frame.topSlot > lastSlot;
  const endTimestamp = frame.slotTiming
    ? endTimestampOf(read.epochNumber, frame.epochDuration, frame.slotTiming)
    : null;
  return {
    epochNumber: Number(read.epochNumber),
    epochDuration: frame.epochDuration,
    firstSlot: Number(read.epochNumber * BigInt(frame.epochDuration)),
    lastSlot: Number(lastSlot),
    ended,
    ...(frame.slotTiming && endTimestamp !== null
      ? { slotDuration: frame.slotTiming.slotDuration, endTimestamp }
      : {}),
    ...(ended && read.fullProofTimestamp !== null
      ? { fullProofTimestamp: read.fullProofTimestamp }
      : {}),
    status: canonicalNativeStatus(last.height, tips),
    firstCheckpoint: firstCheckpoint.checkpointNumber,
    lastCheckpoint: lastCheckpoint.checkpointNumber,
    checkpointCount: checkpoints.length,
    firstBlock: first.height,
    lastBlock: last.height,
    blockCount: blocks.length,
    txCount: blocks.reduce((sum, block) => sum + block.txCount, 0),
    firstBlockTimestamp: first.timestamp,
    lastBlockTimestamp: last.timestamp,
    proofs: read.proofs.map(toCheckpointProof),
    checkpoints,
  };
};

export const READ_ONLY_SNAPSHOT = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

// The slot walk passes over blocks without a checkpoint number, so its work is not bounded by the page.
const EPOCH_READ_DEADLINE_MS = 5_000;

/**
 * Starts an epoch read in `dbTx`, with no JIT (the walks' row estimates pass
 * its cost threshold on a page of epochs, and compiling them takes longer
 * than running them), and returns the reader for its statements: before
 * each, it sets the statement timeout to the time left until `deadlineMs`
 * after the start, at least 1 ms. So the read's SQL statements are cancelled
 * once `deadlineMs` have passed since it started; work outside SQL is not
 * interrupted.
 */
export const startEpochRead = async (
  dbTx: DbReader,
  deadlineMs = EPOCH_READ_DEADLINE_MS,
): Promise<DbReader> => {
  const deadline = performance.now() + deadlineMs;
  const timeLeft = () =>
    String(Math.max(1, Math.ceil(deadline - performance.now())));
  await dbTx.execute(
    sql`SELECT set_config('statement_timeout', ${timeLeft()}, true), set_config('jit', 'off', true)`,
  );
  return {
    execute: async <TRow extends Record<string, unknown>>(
      query: SQLWrapper,
    ) => {
      await dbTx.execute(
        sql`SELECT set_config('statement_timeout', ${timeLeft()}, true)`,
      );
      return dbTx.execute<TRow>(query);
    },
  };
};

/**
 * Whether getEpoch finds the epoch: a checkpoint of the current rollup
 * version is headed in its slots. Reads the heads only, in one snapshot.
 */
export const hasEpoch = async (epochNumber: bigint): Promise<boolean> => {
  const version = await checkpointRollupVersion();
  if (version === null) {
    return false;
  }
  return db().transaction(async (tx) => {
    const dbTx = await startEpochRead(tx);
    const frame = await readEpochFrame(dbTx, version);
    if (!frame || epochNumber * BigInt(frame.epochDuration) > INT8_MAX) {
      return false;
    }
    const headsOf = await readEpochHeads(dbTx, version, frame.epochDuration, [
      epochNumber,
    ]);
    return (headsOf.get(epochNumber)?.length ?? 0) > 0;
  }, READ_ONLY_SNAPSHOT);
};

/**
 * One epoch of the current rollup version, read in one snapshot; null while
 * the rollup's epoch length is not stored or no checkpoint lies in the epoch.
 */
export const getEpoch = async (
  epochNumber: bigint,
): Promise<ChicmozL2Epoch | null> => {
  const version = await checkpointRollupVersion();
  if (version === null) {
    return null;
  }
  const read = await db().transaction(async (tx) => {
    const dbTx = await startEpochRead(tx);
    const frame = await readEpochFrame(dbTx, version);
    if (!frame || epochNumber * BigInt(frame.epochDuration) > INT8_MAX) {
      return null;
    }
    const [epoch] = await readEpochs(dbTx, version, frame.epochDuration, [
      epochNumber,
    ]);
    return epoch ? { frame, epoch } : null;
  }, READ_ONLY_SNAPSHOT);
  if (!read) {
    return null;
  }
  reportUntrusted(read.epoch.checkpoints.map(({ head }) => head));
  return chicmozL2EpochSchema.parse(
    epochOf(read.epoch, read.frame, await getTips()),
  );
};
