import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { type ChicmozL1L2BlockProposed } from "@chicmoz-pkg/types";
import {
  type SQL,
  and,
  between,
  count,
  eq,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS } from "../../../../environment.js";
import { logger } from "../../../../logger.js";
import {
  archive,
  globalVariables,
  header,
  l2Block,
} from "../../schema/l2block/index.js";
import { withChainLock } from "../chain-lock.js";
import { type DbTx } from "../utils.js";
import {
  MAX_BLOCKS_PER_CHECKPOINT,
  MAX_CHECKPOINTS_PER_EPOCH,
  currentRollup,
} from "./matched-block.js";

// One epoch of full checkpoints.
const PLACEMENT_WINDOW = BigInt(
  MAX_CHECKPOINTS_PER_EPOCH * MAX_BLOCKS_PER_CHECKPOINT,
);
// The per-proposal fill holds the chain lock, which the chain writer waits
// for at most 10 s.
const PLACEMENT_STATEMENT_TIMEOUT_MS = 5_000;
const DIFFERING_SAMPLE = 20;
const INT8_MAX = 2n ** 63n - 1n;

export type FillHeights = { from: bigint; to: bigint };

const fillSummarySchema = z.object({
  written: z.number(),
  canonical: z.number(),
  noAnchor: z.number(),
  lowestGroup: z.number(),
  highestGroup: z.number(),
  unconfirmed: z.number(),
  besideDiffering: z.number(),
  differing: z.number(),
  differingSample: z.array(z.string()),
});

/**
 * What one fill did. `written`: blocks labelled; the next five count the
 * canonical blocks it left without a label, by reason; `differing`: blocks
 * whose stored label differs from the chain's count.
 */
export type FillSummary = z.infer<typeof fillSummarySchema>;

/**
 * The checkpoint history fill, one statement. Over the canonical blocks of
 * each rollup version, `heights` bounding those it reads:
 * - a run is a maximal stretch of consecutive heights in which each block's
 *   last archive root is the stored archive root of the block below;
 * - in a run, consecutive blocks of one slot form a group, and groups count
 *   up by one: each slot of a chain holds one checkpoint;
 * - the run's lowest anchor fixes the count for the whole run: height 1 is
 *   index 0 of checkpoint 1, and a block with both fields stored carries its
 *   own number; a run without an anchor is not counted;
 * - a group is written only when a finalized proposal under the current
 *   rollup's address carries its counted number and one of its blocks'
 *   archive roots, none of its blocks holds a stored label that differs from
 *   the count, and it is not the lowest group of a run that starts above
 *   height 1, whose first block may be missing, nor a group that goes on
 *   above `heights`, whose differing label may lie there; only blocks with
 *   both fields NULL are written, with `height - the group's first height`
 *   as the index.
 *
 * The plan does not depend on statistics: the only lookup per block is the
 * LATERAL probe of the proposal primary key, no derived set is joined to a
 * table, and the UPDATE reaches its rows through a jsonb map computed once.
 */
export const fillStatement = (heights?: FillHeights): SQL => {
  const within = (height: SQL) =>
    heights
      ? sql`AND ${height} BETWEEN ${heights.from} AND ${heights.to}`
      : sql``;
  // Whether the canonical block just above the upper bound is linked to the
  // block at the bound and in its slot: that block's group goes on past it.
  const continuesAbove = heights
    ? sql`CASE WHEN bl.height = ${heights.to} THEN EXISTS (
        SELECT 1 FROM "l2Block" n
        JOIN header nh ON nh.block_hash = n.hash
        JOIN global_variables ngv ON ngv.header_id = nh.id
        JOIN last_archive nla ON nla.header_id = nh.id
        WHERE n.version = bl.version AND n.height = bl.height + 1
          AND n.orphan_timestamp IS NULL
          AND nla.root = a.root AND ngv.slot_number = gv.slot_number
      ) ELSE false END`
    : sql`false`;
  return sql`
WITH
rollup AS MATERIALIZED (SELECT r.address FROM ${currentRollup} r),
blk AS (
  SELECT bl.hash, bl.version, bl.height,
         bl.checkpoint_number AS num, bl.index_within_checkpoint AS ix,
         gv.slot_number AS slot, a.root, la.root AS parent_root,
         ${continuesAbove} AS continues
  FROM "l2Block" bl
  JOIN header h ON h.block_hash = bl.hash
  JOIN global_variables gv ON gv.header_id = h.id
  JOIN archive a ON a.block_hash = bl.hash
  JOIN last_archive la ON la.header_id = h.id
  WHERE bl.orphan_timestamp IS NULL ${within(sql`bl.height`)}
),
link AS (
  SELECT blk.*,
         coalesce(lag(height) OVER v = height - 1 AND lag(root) OVER v = parent_root, false) AS linked,
         lag(slot) OVER v AS prev_slot
  FROM blk
  WINDOW v AS (PARTITION BY version ORDER BY height)
),
seg AS (
  SELECT hash, version, height, num, ix, slot, root, continues,
         sum((NOT linked)::int) OVER v AS run,
         sum((NOT linked OR slot IS DISTINCT FROM prev_slot)::int) OVER v AS grp
  FROM link
  WINDOW v AS (PARTITION BY version ORDER BY height ROWS UNBOUNDED PRECEDING)
),
anchored AS (
  SELECT seg.*,
         min(height) OVER r AS run_first,
         min(grp) OVER r AS run_grp,
         min(height) FILTER (WHERE height = 1 OR (num IS NOT NULL AND ix IS NOT NULL)) OVER r AS anchor,
         min(height) OVER (PARTITION BY version, grp) AS grp_first
  FROM seg
  WINDOW r AS (PARTITION BY version, run)
),
shifted AS (
  SELECT anchored.*,
         max(CASE WHEN height = 1 THEN 1 ELSE num END - grp)
           FILTER (WHERE height = anchor) OVER (PARTITION BY version, run) AS shift
  FROM anchored
),
numbered AS (
  SELECT hash, version, height, num, ix, root, grp, run_first, run_grp, continues,
         -- NULL, not an error, where a stored label would carry the count past the bigint maximum.
         CASE WHEN shift <= ${INT8_MAX}::bigint - grp THEN grp + shift END AS counted,
         height - grp_first AS idx,
         NOT (num IS NULL AND ix IS NULL) AS labelled
  FROM shifted
),
confirmed AS (
  SELECT hash, version, height, num, ix, grp, run_first, run_grp, continues, counted, idx, labelled,
         hit.hit IS NOT NULL AS confirms,
         labelled AND (num IS DISTINCT FROM counted OR ix IS DISTINCT FROM idx) AS differs
  FROM numbered
  LEFT JOIN LATERAL (
    SELECT true AS hit
    FROM l1_l2_block_proposed p
    WHERE p.l2_block_number = numbered.counted
      AND p.archive = numbered.root
      AND p.is_finalized IS TRUE
      AND lower(p.l1_contract_address) = (SELECT address FROM rollup)
    OFFSET 0
  ) hit ON true
),
verdict AS (
  SELECT hash, height, num, ix, counted, idx, labelled, differs,
         CASE
           WHEN counted IS NULL THEN 'no_anchor'
           WHEN grp = run_grp AND run_first <> 1 THEN 'lowest_group'
           WHEN bool_or(continues) OVER w THEN 'highest_group'
           WHEN bool_or(differs) OVER w THEN 'beside_differing'
           WHEN NOT bool_or(confirms) OVER w THEN 'unconfirmed'
         END AS reason
  FROM confirmed
  WINDOW w AS (PARTITION BY version, grp)
),
labels AS (
  SELECT jsonb_object_agg(hash, jsonb_build_array(counted, idx)) AS m
  FROM verdict
  WHERE reason IS NULL AND num IS NULL AND ix IS NULL
),
written AS (
  UPDATE "l2Block" b
  SET checkpoint_number = ((SELECT m FROM labels) -> b.hash ->> 0)::bigint,
      index_within_checkpoint = ((SELECT m FROM labels) -> b.hash ->> 1)::integer
  WHERE (SELECT m FROM labels) ? b.hash
    AND b.orphan_timestamp IS NULL
    AND b.checkpoint_number IS NULL
    AND b.index_within_checkpoint IS NULL
    ${within(sql`b.height`)}
  RETURNING 1
)
SELECT
  (SELECT count(*) FROM written)::int AS "written",
  count(*)::int AS "canonical",
  count(*) FILTER (WHERE reason = 'no_anchor' AND NOT labelled)::int AS "noAnchor",
  count(*) FILTER (WHERE reason = 'lowest_group' AND NOT labelled)::int AS "lowestGroup",
  count(*) FILTER (WHERE reason = 'highest_group' AND NOT labelled)::int AS "highestGroup",
  count(*) FILTER (WHERE reason = 'unconfirmed' AND NOT labelled)::int AS "unconfirmed",
  count(*) FILTER (WHERE reason = 'beside_differing' AND NOT labelled)::int AS "besideDiffering",
  count(*) FILTER (WHERE reason = 'beside_differing' AND differs)::int AS "differing",
  coalesce((array_agg(
    'height ' || height || ' stored ' || coalesce(num::text, '-') || '/' || coalesce(ix::text, '-')
      || ', counted ' || counted || '/' || idx
    ORDER BY height) FILTER (WHERE reason = 'beside_differing' AND differs))[1:${DIFFERING_SAMPLE}],
    '{}') AS "differingSample"
FROM verdict`;
};

/**
 * The fill's settings for the rest of `dbTx`: its statement timeout, and no
 * JIT, whose compile of the window functions costs as much as running them.
 */
export const applyFillSettings = (
  dbTx: DbTx,
  timeoutMs = CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS,
) =>
  dbTx.execute(
    sql`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true), set_config('jit', 'off', true)`,
  );

/**
 * Runs the fill in `dbTx`, which holds the chain lock: the fill's UPDATE and
 * the chain writer's demotes and promotes lock the same rows in different
 * orders.
 */
export const fillCheckpoints = async (
  dbTx: DbTx,
  heights?: FillHeights,
  timeoutMs?: number,
): Promise<FillSummary> => {
  await applyFillSettings(dbTx, timeoutMs);
  const { rows } = await dbTx.execute(fillStatement(heights));
  return fillSummarySchema.parse(rows[0]);
};

const logFill = (where: string, s: FillSummary) => {
  logger.info(
    `Checkpoint fill ${where}: read ${s.canonical} canonical blocks, labelled ${s.written}; left without a label: ${s.noAnchor} in runs with no anchor, ${s.lowestGroup} in the lowest group of a run that starts above height 1, ${s.highestGroup} in the highest group of a run that goes on above the fill's heights, ${s.unconfirmed} with no finalized proposal for their count, ${s.besideDiffering} beside a differing label`,
  );
  if (s.differing > 0) {
    logger.warn(
      `CHECKPOINT_LABEL_DIFFERS: checkpoint fill ${where}: ${s.differing} stored labels differ from the chain's count, their groups left alone; first ${s.differingSample.length}: ${s.differingSample.join("; ")}`,
    );
  }
};

const unplacedCount = async (): Promise<number> => {
  const [row] = await db()
    .select({ blocks: count() })
    .from(l2Block)
    .where(
      and(isNull(l2Block.orphan_timestamp), isNull(l2Block.checkpointNumber)),
    );
  return row?.blocks ?? 0;
};

const atStartUp = async (step: () => Promise<void>): Promise<void> => {
  try {
    await step();
  } catch (e) {
    logger.error(
      `CHECKPOINT_FILL_FAILED at start-up, the start goes on: ${(e as Error).message}`,
    );
  }
};

/**
 * Fills every canonical block that has no checkpoint, under the statement
 * timeout. A failure, of the fill or of either count, is logged and the start
 * goes on; the count of canonical blocks still without a checkpoint is logged
 * after a failed fill too.
 */
export const fillCheckpointsAtStartUp = async (): Promise<void> => {
  await atStartUp(async () => {
    if ((await unplacedCount()) > 0) {
      logFill(
        "at start-up",
        await withChainLock((dbTx) => fillCheckpoints(dbTx)),
      );
    }
  });
  await atStartUp(async () => {
    logger.info(
      `${await unplacedCount()} canonical blocks have no checkpoint after the start-up fill`,
    );
  });
};

/**
 * Fills the heights within PLACEMENT_WINDOW of the canonical block that
 * carries a finalized proposal's archive root, when a canonical block of its
 * slot has no label. A frame that is not finalized places nothing: the fill
 * confirms with finalized proposals only, and the finalized delivery of the
 * same proposal places. A block whose stored number differs from the
 * proposal's is logged and nothing changes. Throws on a database error, the
 * chain lock's timeout and the fill's own 5 s statement timeout included.
 */
export const placeCheckpointOfProposal = async ({
  checkpointNumber,
  archive: archiveRoot,
  isFinalized,
}: Pick<
  ChicmozL1L2BlockProposed,
  "checkpointNumber" | "archive" | "isFinalized"
>): Promise<void> => {
  if (!isFinalized) {
    return;
  }
  const matched = await db()
    .select({
      hash: l2Block.hash,
      height: l2Block.height,
      version: l2Block.version,
      checkpointNumber: l2Block.checkpointNumber,
      slot: globalVariables.slotNumber,
    })
    .from(archive)
    .innerJoin(l2Block, eq(l2Block.hash, archive.fk))
    .innerJoin(header, eq(header.blockHash, l2Block.hash))
    .innerJoin(globalVariables, eq(globalVariables.headerId, header.id))
    .where(and(eq(archive.root, archiveRoot), isNull(l2Block.orphan_timestamp)))
    .limit(2);
  if (matched.length > 1) {
    logger.error(
      `CHECKPOINT_ARCHIVE_AMBIGUOUS: several canonical blocks carry archive root ${archiveRoot} of finalized proposal ${checkpointNumber}; nothing placed`,
    );
  }
  if (matched.length !== 1) {
    return;
  }
  const [block] = matched;
  if (
    block.checkpointNumber !== null &&
    block.checkpointNumber !== checkpointNumber
  ) {
    logger.error(
      `CHECKPOINT_NUMBER_MISMATCH: finalized proposal ${checkpointNumber} carries the archive root of block ${block.height} (${block.hash}), stored under checkpoint ${block.checkpointNumber}; nothing placed`,
    );
    return;
  }
  const heights = {
    from: block.height - PLACEMENT_WINDOW,
    to: block.height + PLACEMENT_WINDOW,
  };
  const [unlabelled] = await db()
    .select({ hash: l2Block.hash })
    .from(l2Block)
    .innerJoin(header, eq(header.blockHash, l2Block.hash))
    .innerJoin(globalVariables, eq(globalVariables.headerId, header.id))
    .where(
      and(
        eq(l2Block.version, block.version),
        between(l2Block.height, heights.from, heights.to),
        isNull(l2Block.orphan_timestamp),
        or(
          isNull(l2Block.checkpointNumber),
          isNull(l2Block.indexWithinCheckpoint),
        ),
        eq(globalVariables.slotNumber, block.slot),
      ),
    )
    .limit(1);
  if (!unlabelled) {
    return;
  }
  logFill(
    `around finalized proposal ${checkpointNumber} (heights ${heights.from} to ${heights.to})`,
    await withChainLock((dbTx) =>
      fillCheckpoints(dbTx, heights, PLACEMENT_STATEMENT_TIMEOUT_MS),
    ),
  );
};
