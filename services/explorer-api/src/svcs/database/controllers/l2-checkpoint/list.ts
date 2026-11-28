import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL2CheckpointSummary,
  chicmozL2CheckpointSummarySchema,
} from "@chicmoz-pkg/types";
import { type SQL, sql } from "drizzle-orm";
import { l2Block } from "../../schema/l2block/index.js";
import { getTips } from "../l2/tips.js";
import {
  checkpointRollupVersion,
  readCheckpointHeads,
  readCheckpointMembers,
  reportUntrusted,
  summaryOf,
} from "./get.js";
import { INT8_MAX } from "./matched-block.js";

/** The highest number within `bound` that a canonical block of `version` carries: one probe of the checkpoint index. */
const highestNumber = (version: number, bound: SQL) => sql`
  SELECT l.checkpoint_number FROM ${l2Block} l
  WHERE l.version = ${version} AND l.orphan_timestamp IS NULL AND l.checkpoint_number ${bound}
  ORDER BY l.checkpoint_number DESC
  LIMIT 1
`;

/**
 * The page's numbers as a FROM item `q(n)`, each found by skipping down the
 * index from the one before it, so a number that many blocks carry costs
 * one probe, not a read of its blocks.
 */
const pageOfNumbers = (version: number, from: bigint, limit: number) => sql`(
  WITH RECURSIVE page(n, depth) AS (
    SELECT (${highestNumber(version, sql`<= ${from}::bigint`)}), 1
    UNION ALL
    SELECT (${highestNumber(version, sql`< page.n`)}), page.depth + 1
    FROM page WHERE page.n IS NOT NULL AND page.depth < ${limit}
  )
  SELECT n FROM page WHERE n IS NOT NULL
) AS q(n)`;

/**
 * A page of the current rollup version's checkpoints, highest number first,
 * starting at `from` (inclusive; the newest when undefined), read in one
 * snapshot with a fixed number of statements whatever the page size.
 */
export const getCheckpoints = async ({
  from,
  limit,
}: {
  from: bigint | undefined;
  limit: number;
}): Promise<ChicmozL2CheckpointSummary[]> => {
  const version = await checkpointRollupVersion();
  if (version === null) {
    return [];
  }
  const { heads, members } = await db().transaction(
    async (dbTx) => {
      const heads = await readCheckpointHeads(
        dbTx,
        version,
        pageOfNumbers(version, from ?? INT8_MAX, limit),
      );
      return {
        heads,
        members: await readCheckpointMembers(dbTx, version, heads),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  reportUntrusted(heads);
  const tips = await getTips();
  return heads.map((head) =>
    chicmozL2CheckpointSummarySchema.parse(
      summaryOf(head, members.get(head.checkpointNumber) ?? [], tips),
    ),
  );
};
