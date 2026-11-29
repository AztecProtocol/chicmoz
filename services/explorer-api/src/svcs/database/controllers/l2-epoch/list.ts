import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL2EpochSummary,
  chicmozL2EpochSummarySchema,
} from "@chicmoz-pkg/types";
import { sql } from "drizzle-orm";
import { getTips } from "../l2/tips.js";
import {
  checkpointRollupVersion,
  reportUntrusted,
} from "../l2-checkpoint/get.js";
import { type DbReader, INT8_MAX } from "../l2-checkpoint/matched-block.js";
import {
  type EpochRead,
  READ_ONLY_SNAPSHOT,
  epochOf,
  highestLabelledSlot,
  lastSlotOf,
  readEpochFrame,
  readEpochs,
  startEpochRead,
} from "./get.js";

/**
 * The page's epoch numbers, highest first: those whose slots hold a canonical
 * labelled block of `version`, each found by one walk down the slot index
 * from the epoch above it.
 */
const pageOfEpochs = async (
  dbTx: DbReader,
  version: number,
  epochDuration: number,
  fromSlot: bigint,
  limit: number,
): Promise<bigint[]> => {
  const duration = sql`${epochDuration}::bigint`;
  const { rows } = await dbTx.execute<{ e: string }>(sql`
    WITH RECURSIVE page(e, depth) AS (
      SELECT (${highestLabelledSlot(version, sql`${fromSlot}::bigint`)}) / ${duration}, 1
      UNION ALL
      SELECT (${highestLabelledSlot(version, sql`page.e * ${duration} - 1`)}) / ${duration}, page.depth + 1
      FROM page WHERE page.e > 0 AND page.depth < ${limit}
    )
    SELECT page.e::text AS e FROM page WHERE page.e IS NOT NULL ORDER BY page.e DESC
  `);
  return rows.map((row) => BigInt(row.e));
};

// A walk step whose epoch holds only labels of checkpoints headed in other
// epochs (a reorg in progress or a stray label) resolves to no row, and the
// next walk goes on below it. A consistent chain needs none; three bound a
// request to four walks' reads.
const EXTRA_WALKS_MAX = 3;

/**
 * A page of the current rollup version's epochs, highest number first,
 * starting at `from` (inclusive; the newest when undefined), read in one
 * snapshot with a fixed number of statements per walk whatever the page
 * size. Empty while the rollup's epoch length is not stored.
 */
export const getEpochs = async ({
  from,
  limit,
}: {
  from: bigint | undefined;
  limit: number;
}): Promise<ChicmozL2EpochSummary[]> => {
  const version = await checkpointRollupVersion();
  if (version === null) {
    return [];
  }
  const read = await db().transaction(async (dbTx) => {
    const toTimeLeft = await startEpochRead(dbTx);
    const frame = await readEpochFrame(dbTx, version);
    if (!frame) {
      return null;
    }
    const epochs: EpochRead[] = [];
    let fromSlot =
      from === undefined ? INT8_MAX : lastSlotOf(from, frame.epochDuration);
    for (let walk = 0; walk <= EXTRA_WALKS_MAX; walk++) {
      const wanted = limit - epochs.length;
      await toTimeLeft();
      const epochNumbers = await pageOfEpochs(
        dbTx,
        version,
        frame.epochDuration,
        fromSlot,
        wanted,
      );
      await toTimeLeft();
      epochs.push(
        ...(await readEpochs(dbTx, version, frame.epochDuration, epochNumbers)),
      );
      const lowest = epochNumbers[epochNumbers.length - 1];
      if (
        epochs.length >= limit ||
        epochNumbers.length < wanted ||
        lowest === undefined ||
        lowest === 0n
      ) {
        break;
      }
      fromSlot = lastSlotOf(lowest - 1n, frame.epochDuration);
    }
    return { frame, epochs };
  }, READ_ONLY_SNAPSHOT);
  if (!read) {
    return [];
  }
  reportUntrusted(
    read.epochs.flatMap((epoch) => epoch.checkpoints.map(({ head }) => head)),
  );
  const tips = await getTips();
  // The summary schema strips the detail's `checkpoints`.
  return read.epochs.map((epoch) =>
    chicmozL2EpochSummarySchema.parse(epochOf(epoch, read.frame, tips)),
  );
};
