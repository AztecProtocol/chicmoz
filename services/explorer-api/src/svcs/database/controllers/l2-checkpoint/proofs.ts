import {
  type ChicmozL1L2ProofVerified,
  chicmozL1L2ProofVerifiedSchema,
} from "@chicmoz-pkg/types";
import { sql } from "drizzle-orm";
import { logger } from "../../../../logger.js";
import {
  archive,
  globalVariables,
  header,
  l1L2BlockProposedTable,
  l1L2ProofVerifiedTable,
  l2Block,
} from "../../schema/l2block/index.js";
import {
  type CheckpointAnchor,
  type DbReader,
  MATCH_ORDER,
  MAX_BLOCKS_PER_CHECKPOINT,
  MAX_CHECKPOINTS_PER_EPOCH,
  currentRollup,
} from "./matched-block.js";

type Row =
  | {
      untrusted: false;
      anchor: number;
      l1_contract_address: string;
      end_number: string;
      l1_block_number: string;
      l1_block_hash: string;
      l1_transaction_hash: string | null;
      l1_block_timestamp: string;
      is_finalized: boolean;
      prover_id: string;
    }
  | { untrusted: true; end_number: string };

// `E <= least(N, MAX - 31) + 31` is `E - N < 32` without an int8 overflow
// for any N, and keeps both bounds on the key's index.
const LAST_END_OFFSET = MAX_CHECKPOINTS_PER_EPOCH - 1;
const INT8_MAX = 2n ** 63n - 1n;

/**
 * The finalized proofs that cover each checkpoint, earliest L1 block first,
 * at most `limit` each. A proof with end E covers checkpoint N when
 * `N <= E < N + 32` and E's matched block lies in N's epoch
 * (`floor(slot / epochDuration)`), under the rollup address of
 * `l2_chain_info`, whose epoch duration this is. Nothing is credited while
 * the duration is unknown, for an end without a matched block, or through an
 * end that more than 72 canonical blocks carry: its labels cannot be trusted.
 *
 * @returns one list per anchor, in the anchors' order.
 */
export const getCheckpointProofs = async (
  dbTx: DbReader,
  anchors: readonly CheckpointAnchor[],
  limit: number,
): Promise<ChicmozL1L2ProofVerified[][]> => {
  const credited = anchors.map((): ChicmozL1L2ProofVerified[] => []);
  if (anchors.length === 0) {
    return credited;
  }
  const values = sql.join(
    anchors.map(
      (a, i) =>
        sql`(${i}::int, ${a.version}::bigint, ${a.checkpointNumber}::bigint, ${a.slot}::bigint, lower(${a.l1ContractAddress}::text))`,
    ),
    sql`, `,
  );
  // `ends` resolves each distinct end once, whatever the number of anchors and
  // provers that reach it. Each lookup in it is a LATERAL with a LIMIT: one
  // index probe per row, never a join that scans a whole table.
  const { rows } = await dbTx.execute<Row>(sql`
    WITH reach AS (
      SELECT a.i, a.version, a.slot, chain.address AS rollup,
        chain.epoch_duration AS d, pr.*
      FROM (VALUES ${values}) AS a(i, version, n, slot, address)
      JOIN ${currentRollup} chain ON chain.address = a.address AND chain.epoch_duration IS NOT NULL
      JOIN ${l1L2ProofVerifiedTable} pr
        ON pr.l2_block_number >= a.n
        AND pr.l2_block_number <= least(a.n, ${INT8_MAX - BigInt(LAST_END_OFFSET)}::bigint) + ${LAST_END_OFFSET}
        AND pr.is_finalized IS TRUE
        AND lower(pr.l1_contract_address) = chain.address
    ),
    ends AS (
      SELECT r.version, r.end_number, e.labelled, e.slot
      FROM (SELECT DISTINCT version, l2_block_number AS end_number, rollup FROM reach) r
      CROSS JOIN LATERAL (
        SELECT count(*) AS labelled,
          (array_agg(cgv.slot_number ORDER BY ${MATCH_ORDER})
            FILTER (WHERE cgv.slot_number IS NOT NULL))[1] AS slot
        FROM (
          -- The order is the checkpoint index's, so that index serves the
          -- read also before the column has statistics.
          SELECT l.hash, l.height FROM ${l2Block} l
          WHERE l.version = r.version AND l.checkpoint_number = r.end_number
            AND l.orphan_timestamp IS NULL
          ORDER BY l.index_within_checkpoint
          LIMIT ${MAX_BLOCKS_PER_CHECKPOINT + 1}
        ) c
        LEFT JOIN LATERAL (
          SELECT ar.root FROM ${archive} ar WHERE ar.block_hash = c.hash LIMIT 1
        ) ca ON true
        LEFT JOIN LATERAL (
          SELECT pp.is_finalized, pp.l1_block_number FROM ${l1L2BlockProposedTable} pp
          WHERE pp.l2_block_number = r.end_number AND pp.archive = ca.root
            AND lower(pp.l1_contract_address) = r.rollup
          LIMIT 1
        ) p ON true
        LEFT JOIN LATERAL (
          SELECT h.id FROM ${header} h
          WHERE h.block_hash = c.hash AND p.l1_block_number IS NOT NULL
          LIMIT 1
        ) ch ON true
        LEFT JOIN LATERAL (
          SELECT gv.slot_number FROM ${globalVariables} gv WHERE gv.header_id = ch.id LIMIT 1
        ) cgv ON true
      ) e
    )
    SELECT * FROM (
      SELECT false AS untrusted, reach.i AS anchor,
        row_number() OVER (
          PARTITION BY reach.i
          ORDER BY reach.l1_block_number, reach.l2_block_number, reach.prover_id
        ) AS rn,
        reach.l1_contract_address, reach.l2_block_number::text AS end_number,
        reach.l1_block_number::text AS l1_block_number, reach.l1_block_hash,
        reach.l1_transaction_hash, reach.l1_block_timestamp::text AS l1_block_timestamp,
        reach.is_finalized, reach.prover_id
      FROM reach
      JOIN ends ON ends.version = reach.version AND ends.end_number = reach.l2_block_number
      WHERE ends.labelled <= ${MAX_BLOCKS_PER_CHECKPOINT}
        AND ends.slot / reach.d = reach.slot / reach.d
    ) credited
    WHERE rn <= ${limit}
    UNION ALL
    SELECT true, NULL, NULL, NULL, end_number::text, NULL, NULL, NULL, NULL, NULL, NULL
    FROM ends WHERE labelled > ${MAX_BLOCKS_PER_CHECKPOINT}
    ORDER BY anchor, rn
  `);
  const untrusted = new Set<string>();
  for (const row of rows) {
    if (row.untrusted) {
      untrusted.add(row.end_number);
      continue;
    }
    credited[row.anchor].push(
      chicmozL1L2ProofVerifiedSchema.parse({
        l1ContractAddress: row.l1_contract_address,
        checkpointNumber: row.end_number,
        l1BlockNumber: row.l1_block_number,
        l1BlockTimestamp: Number(row.l1_block_timestamp),
        l1BlockHash: row.l1_block_hash,
        l1TransactionHash: row.l1_transaction_hash,
        isFinalized: row.is_finalized,
        proverId: row.prover_id,
      }),
    );
  }
  for (const end of untrusted) {
    logger.error(
      `Checkpoint ${end} is carried by more than ${MAX_BLOCKS_PER_CHECKPOINT} canonical blocks; no proof is credited through it`,
    );
  }
  return credited;
};
