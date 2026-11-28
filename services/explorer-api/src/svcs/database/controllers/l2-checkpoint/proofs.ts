import {
  type ChicmozL1L2ProofVerified,
  chicmozL1L2ProofVerifiedSchema,
} from "@chicmoz-pkg/types";
import { sql } from "drizzle-orm";
import { L2_NETWORK_ID } from "../../../../environment.js";
import { logger } from "../../../../logger.js";
import { l2ChainInfoTable } from "../../schema/l2/chain-info.js";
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
} from "./matched-block.js";

type Row = {
  anchor: number;
  untrusted: boolean;
  l1_contract_address: string;
  end_number: string;
  l1_block_number: string;
  l1_block_hash: string;
  l1_transaction_hash: string | null;
  l1_block_timestamp: string;
  is_finalized: boolean;
  prover_id: string;
};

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
  // Each lookup below the proof row is a LATERAL with a LIMIT: one index
  // probe per row, never a join that scans a whole table.
  const { rows } = await dbTx.execute<Row>(sql`
    SELECT * FROM (
      SELECT a.i AS anchor, e.labelled > ${MAX_BLOCKS_PER_CHECKPOINT} AS untrusted,
        pr.l1_contract_address, pr.l2_block_number::text AS end_number,
        pr.l1_block_number::text AS l1_block_number, pr.l1_block_hash,
        pr.l1_transaction_hash, pr.l1_block_timestamp::text AS l1_block_timestamp,
        pr.is_finalized, pr.prover_id,
        row_number() OVER (
          PARTITION BY a.i, e.labelled > ${MAX_BLOCKS_PER_CHECKPOINT}
          ORDER BY pr.l1_block_number, pr.l2_block_number, pr.prover_id
        ) AS rn
      FROM (VALUES ${values}) AS a(i, version, n, slot, address)
      JOIN (
        SELECT ci.epoch_duration AS d,
          lower(ci.l1_contract_addresses ->> 'rollupAddress') AS rollup
        FROM ${l2ChainInfoTable} ci WHERE ci.l2_network_id = ${L2_NETWORK_ID}
      ) chain ON chain.rollup = a.address AND chain.d IS NOT NULL
      JOIN ${l1L2ProofVerifiedTable} pr
        ON pr.l2_block_number >= a.n
        AND pr.l2_block_number <= least(a.n, ${INT8_MAX - BigInt(LAST_END_OFFSET)}::bigint) + ${LAST_END_OFFSET}
        AND pr.is_finalized IS TRUE
        AND lower(pr.l1_contract_address) = chain.rollup
      CROSS JOIN LATERAL (
        SELECT count(*) AS labelled,
          (array_agg(cgv.slot_number ORDER BY ${MATCH_ORDER})
            FILTER (WHERE cgv.slot_number IS NOT NULL))[1] AS slot
        FROM (
          -- The order is the checkpoint index's, so that index serves the
          -- read also before the column has statistics.
          SELECT l.hash, l.height FROM ${l2Block} l
          WHERE l.version = a.version AND l.checkpoint_number = pr.l2_block_number
            AND l.orphan_timestamp IS NULL
          ORDER BY l.index_within_checkpoint
          LIMIT ${MAX_BLOCKS_PER_CHECKPOINT + 1}
        ) c
        LEFT JOIN LATERAL (
          SELECT ar.root FROM ${archive} ar WHERE ar.block_hash = c.hash LIMIT 1
        ) ca ON true
        LEFT JOIN LATERAL (
          SELECT pp.is_finalized, pp.l1_block_number FROM ${l1L2BlockProposedTable} pp
          WHERE pp.l2_block_number = pr.l2_block_number AND pp.archive = ca.root
            AND lower(pp.l1_contract_address) = chain.rollup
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
      WHERE e.labelled > ${MAX_BLOCKS_PER_CHECKPOINT}
        OR e.slot / chain.d = a.slot / chain.d
    ) credited
    WHERE rn <= ${limit}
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
