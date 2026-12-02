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
  INT8_MAX,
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
      full_proof_timestamp: string | null;
    }
  | { untrusted: true; end_number: string };

// `E <= least(N, MAX - 31) + 31` is `E - N < 32` without an int8 overflow
// for any N, and keeps both bounds on the key's index.
const LAST_END_OFFSET = MAX_CHECKPOINTS_PER_EPOCH - 1;

export type ProofsAnchor = CheckpointAnchor & {
  /**
   * The last checkpoint of the anchor's epoch as far as is stored; the
   * earliest L1 block time of the proofs credited through it is also read.
   */
  fullEnd?: bigint;
};

export type CreditedProofs = {
  /** At most the limit, earliest L1 block first. */
  proofs: ChicmozL1L2ProofVerified[];
  /**
   * The earliest L1 block time, in Unix ms, of the proofs credited to the
   * anchor whose end is its `fullEnd`, also those past the limit. Null when
   * there is none, no `fullEnd`, or nothing shows `fullEnd` is the epoch's
   * last: that takes canonical blocks of the version labelled `fullEnd + 1`,
   * at most 72, all in later epochs than the anchor's.
   */
  fullProofTimestamp: number | null;
};

/**
 * The finalized proofs that cover each checkpoint, earliest L1 block first,
 * at most `limit` each. A proof with end E covers checkpoint N when
 * `N <= E < N + 32` and E's matched block lies in N's epoch
 * (`floor(slot / epochDuration)`), under the rollup address of
 * `l2_chain_info`, whose epoch duration this is. Nothing is credited while
 * the duration is unknown, for an end without a matched block, or through an
 * end that more than 72 canonical blocks carry: its labels cannot be trusted.
 *
 * @returns one entry per anchor, in the anchors' order.
 */
export const readCreditedProofs = async (
  dbTx: DbReader,
  anchors: readonly ProofsAnchor[],
  limit: number,
): Promise<CreditedProofs[]> => {
  const credited = anchors.map(
    (): CreditedProofs => ({ proofs: [], fullProofTimestamp: null }),
  );
  if (anchors.length === 0) {
    return credited;
  }
  const values = sql.join(
    anchors.map(
      (a, i) =>
        sql`(${i}::int, ${a.version}::bigint, ${a.checkpointNumber}::bigint, ${a.slot}::bigint, lower(${a.l1ContractAddress}::text), ${a.fullEnd ?? null}::bigint)`,
    ),
    sql`, `,
  );
  const creditedReach = sql`
    FROM reach
    JOIN ends ON ends.version = reach.version AND ends.end_number = reach.l2_block_number
    WHERE ends.labelled <= ${MAX_BLOCKS_PER_CHECKPOINT}
      AND ends.slot / reach.d = reach.slot / reach.d`;
  // Aggregated apart from the cut list, so its row_number can stop each
  // anchor's rows at the limit; and only when an anchor asks. MATERIALIZED
  // keeps it to one evaluation, however the join below is planned.
  const asksFullProof = anchors.some((a) => a.fullEnd !== undefined);
  const fullProofs = asksFullProof
    ? sql`,
    full_proofs AS MATERIALIZED (
      SELECT f.i, f.ts FROM (
        SELECT reach.i, reach.version, reach.full_end, reach.slot, reach.d,
          min(reach.l1_block_timestamp) AS ts
        ${creditedReach}
          AND reach.l2_block_number = reach.full_end
        GROUP BY reach.i, reach.version, reach.full_end, reach.slot, reach.d
      ) f
      -- NULL, so no row, when no such block is stored or more than 72 are.
      WHERE (
        SELECT CASE WHEN count(*) <= ${MAX_BLOCKS_PER_CHECKPOINT} THEN min(gv.slot_number) END
        FROM (
          SELECT l.hash FROM ${l2Block} l
          WHERE l.version = f.version
            AND l.checkpoint_number = (CASE WHEN f.full_end < ${INT8_MAX}::bigint THEN f.full_end + 1 END)
            AND l.orphan_timestamp IS NULL
          ORDER BY l.index_within_checkpoint
          LIMIT ${MAX_BLOCKS_PER_CHECKPOINT + 1}
        ) c
        CROSS JOIN LATERAL (SELECT h.id FROM ${header} h WHERE h.block_hash = c.hash LIMIT 1) h
        CROSS JOIN LATERAL (
          SELECT gv.slot_number FROM ${globalVariables} gv WHERE gv.header_id = h.id LIMIT 1
        ) gv
      ) / f.d > f.slot / f.d
    )`
    : sql``;
  const fullProofJoin = asksFullProof
    ? sql`LEFT JOIN full_proofs fp ON fp.i = credited.anchor`
    : sql``;
  const fullProofTimestamp = asksFullProof
    ? sql`fp.ts::text`
    : sql`NULL::text`;
  // `ends` resolves each distinct end once, however many anchors and provers
  // reach it; a LIMIT or an aggregate keeps each of its LATERALs correlated to
  // the end rather than flattened into a join.
  const { rows } = await dbTx.execute<Row>(sql`
    WITH reach AS (
      SELECT a.i, a.version, a.slot, a.full_end, chain.address AS rollup,
        chain.epoch_duration AS d, pr.*
      FROM (VALUES ${values}) AS a(i, version, n, slot, address, full_end)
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
          -- The checkpoint index's order, so that index can satisfy the
          -- LIMIT without a sort.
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
    )${fullProofs}
    SELECT credited.*, ${fullProofTimestamp} AS full_proof_timestamp FROM (
      SELECT false AS untrusted, reach.i AS anchor,
        row_number() OVER (
          PARTITION BY reach.i
          ORDER BY reach.l1_block_number, reach.l2_block_number, reach.prover_id
        ) AS rn,
        reach.l1_contract_address, reach.l2_block_number::text AS end_number,
        reach.l1_block_number::text AS l1_block_number, reach.l1_block_hash,
        reach.l1_transaction_hash, reach.l1_block_timestamp::text AS l1_block_timestamp,
        reach.is_finalized, reach.prover_id
      ${creditedReach}
    ) credited
    ${fullProofJoin}
    WHERE rn <= ${limit}
    UNION ALL
    SELECT true, NULL, NULL, NULL, end_number::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM ends WHERE labelled > ${MAX_BLOCKS_PER_CHECKPOINT}
    ORDER BY anchor, rn
  `);
  const untrusted = new Set<string>();
  for (const row of rows) {
    if (row.untrusted) {
      untrusted.add(row.end_number);
      continue;
    }
    const ofAnchor = credited[row.anchor];
    ofAnchor.fullProofTimestamp =
      row.full_proof_timestamp === null
        ? null
        : Number(row.full_proof_timestamp);
    ofAnchor.proofs.push(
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

/** readCreditedProofs' lists alone. */
export const getCheckpointProofs = async (
  dbTx: DbReader,
  anchors: readonly CheckpointAnchor[],
  limit: number,
): Promise<ChicmozL1L2ProofVerified[][]> =>
  (await readCreditedProofs(dbTx, anchors, limit)).map(({ proofs }) => proofs);
