import {
  type ChicmozL1L2BlockProposed,
  type HexString,
  chicmozL1L2BlockProposedSchema,
} from "@chicmoz-pkg/types";
import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { type NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import { type PgQueryResultKind } from "drizzle-orm/pg-core";
import { L2_NETWORK_ID } from "../../../../environment.js";
import { l2ChainInfoTable } from "../../schema/l2/chain-info.js";
import {
  archive,
  globalVariables,
  header,
  l1L2BlockProposedTable,
  l2Block,
  lastArchive,
} from "../../schema/l2block/index.js";

/** Protocol caps: `MAX_BLOCKS_PER_CHECKPOINT`, `MAX_CHECKPOINTS_PER_EPOCH`. */
export const MAX_BLOCKS_PER_CHECKPOINT = 72;
export const MAX_CHECKPOINTS_PER_EPOCH = 32;
/** Postgres' bigint maximum. */
export const INT8_MAX = 2n ** 63n - 1n;

/** What a read needs of a transaction: its `execute`, awaited. */
export type DbReader = {
  execute: <TRow extends Record<string, unknown> = Record<string, unknown>>(
    query: SQLWrapper,
  ) => Promise<PgQueryResultKind<NodePgQueryResultHKT, TRow>>;
};

const storedRollupAddress = sql`lower(${l2ChainInfoTable.l1ContractAddresses} ->> 'rollupAddress')`;

/**
 * An `l2_chain_info` slot timing column, NULL unless the timing was read for
 * the row's own rollup version and address.
 */
export const slotTimingOfStoredRollup = (column: SQLWrapper): SQL =>
  sql`CASE WHEN ${l2ChainInfoTable.slotTimingRollupVersion} = ${l2ChainInfoTable.rollupVersion} AND ${l2ChainInfoTable.slotTimingRollupAddress} = ${storedRollupAddress} THEN ${column} END`;

/**
 * The current rollup in `l2_chain_info`: its `address`, lower-cased, its
 * `epoch_duration` and `rollup_version`, and its `slot_duration` and
 * `genesis_time`. No row while there is no chain info.
 */
export const currentRollup: SQL = sql`(SELECT ${storedRollupAddress} AS address, ${l2ChainInfoTable.epochDuration}, ${l2ChainInfoTable.rollupVersion}, ${slotTimingOfStoredRollup(l2ChainInfoTable.slotDuration)} AS slot_duration, ${slotTimingOfStoredRollup(l2ChainInfoTable.genesisTime)} AS genesis_time FROM ${l2ChainInfoTable} WHERE ${l2ChainInfoTable.l2NetworkId} = ${L2_NETWORK_ID})`;

/** The current rollup's address, lower-cased; NULL while there is no chain info. */
export const currentRollupAddress: SQL = sql`(SELECT r.address FROM ${currentRollup} r)`;

/**
 * Which matched block wins when several carry a proposal's archive root, over
 * proposal `p` and block `c`: a finalized proposal, then the later one on L1
 * (a re-proposal lands after the proposal it replaces), then the higher block.
 */
export const MATCH_ORDER: SQL = sql.raw(
  "p.is_finalized IS TRUE DESC, p.l1_block_number DESC, c.height DESC",
);

/** A checkpoint placed by its matched block, as proof attribution needs it. */
export type CheckpointAnchor = {
  version: number;
  checkpointNumber: bigint;
  /** The slot of the checkpoint's matched block. */
  slot: number;
  /** The matched proposal's rollup address. */
  l1ContractAddress: string;
};

export type BlockProposal = {
  anchor: CheckpointAnchor;
  proposal: ChicmozL1L2BlockProposed;
};

type Row = {
  block_hash: HexString;
  version: string;
  checkpoint_number: string;
  slot: string;
  l1_contract_address: string;
  l1_block_number: string;
  l1_block_hash: string;
  l1_transaction_hash: string | null;
  l1_block_timestamp: string;
  is_finalized: boolean | null;
  archive: string;
};

/**
 * The L1 proposal each block shows: the one whose archive root a canonical
 * block `c` of the block's checkpoint number carries, at most 71 heights
 * above it, in its slot and linked to it block by block. The number only
 * selects candidates: it is outside the block hash, while height, slot and
 * the parent link are inside it. Orphaned blocks and blocks without a
 * checkpoint number get none.
 */
export const getBlockProposals = async (
  dbTx: DbReader,
  hashes: HexString[],
): Promise<Map<HexString, BlockProposal>> => {
  if (hashes.length === 0) {
    return new Map();
  }
  // A LIMIT or an aggregate keeps each LATERAL correlated to its row rather
  // than flattened into a join.
  const { rows } = await dbTx.execute<Row>(sql`
    SELECT b.hash AS block_hash, b.version::text AS version,
      b.checkpoint_number::text AS checkpoint_number, bs.slot_number::text AS slot,
      m.l1_contract_address, m.l1_block_number::text AS l1_block_number, m.l1_block_hash,
      m.l1_transaction_hash, m.l1_block_timestamp::text AS l1_block_timestamp,
      m.is_finalized, m.archive
    FROM (VALUES ${sql.join(
      hashes.map((hash) => sql`(${hash}::varchar)`),
      sql`, `,
    )}) AS q(hash)
    CROSS JOIN LATERAL (
      SELECT l.hash, l.height, l.version, l.checkpoint_number FROM ${l2Block} l
      WHERE l.hash = q.hash AND l.orphan_timestamp IS NULL AND l.checkpoint_number IS NOT NULL
      LIMIT 1
    ) b
    CROSS JOIN LATERAL (SELECT h.id FROM ${header} h WHERE h.block_hash = b.hash LIMIT 1) bh
    CROSS JOIN LATERAL (
      SELECT gv.slot_number FROM ${globalVariables} gv WHERE gv.header_id = bh.id LIMIT 1
    ) bs
    CROSS JOIN LATERAL (
      -- The number is in the FILTER, not the WHERE, so it is never the access
      -- predicate: a node can label any number of blocks with one number.
      SELECT max(t.height) FILTER (WHERE t.checkpoint_number = b.checkpoint_number) AS height
      FROM ${l2Block} t
      WHERE t.version = b.version AND t.orphan_timestamp IS NULL
        AND t.height >= b.height AND t.height <= b.height + ${MAX_BLOCKS_PER_CHECKPOINT - 1}
    ) top
    CROSS JOIN LATERAL (
      SELECT p.*
      FROM (
        SELECT w.*, bool_and(w.linked) OVER (ORDER BY w.height) AS linked_to_block
        FROM (
          SELECT r.height, r.checkpoint_number, rh.id AS header_id, ra.root AS archive_root,
            COALESCE(r.height = b.height OR (
              lag(r.height) OVER (ORDER BY r.height) = r.height - 1
              AND rl.root = lag(ra.root) OVER (ORDER BY r.height)
            ), false) AS linked
          FROM ${l2Block} r
          CROSS JOIN LATERAL (
            SELECT a.root FROM ${archive} a WHERE a.block_hash = r.hash LIMIT 1
          ) ra
          CROSS JOIN LATERAL (
            SELECT h.id FROM ${header} h WHERE h.block_hash = r.hash LIMIT 1
          ) rh
          CROSS JOIN LATERAL (
            SELECT la.root FROM ${lastArchive} la WHERE la.header_id = rh.id LIMIT 1
          ) rl
          WHERE r.version = b.version AND r.orphan_timestamp IS NULL
            AND r.height >= b.height AND r.height <= top.height
        ) w
      ) c
      CROSS JOIN LATERAL (
        SELECT gv.slot_number FROM ${globalVariables} gv WHERE gv.header_id = c.header_id LIMIT 1
      ) cgv
      CROSS JOIN LATERAL (
        SELECT pp.* FROM ${l1L2BlockProposedTable} pp
        WHERE pp.l2_block_number = c.checkpoint_number AND pp.archive = c.archive_root
        LIMIT 1
      ) p
      WHERE c.linked_to_block AND c.checkpoint_number = b.checkpoint_number
        AND cgv.slot_number = bs.slot_number
        AND lower(p.l1_contract_address) = ${currentRollupAddress}
      ORDER BY ${MATCH_ORDER}
      LIMIT 1
    ) m
  `);
  return new Map(
    rows.map((row) => [
      row.block_hash,
      {
        anchor: {
          version: Number(row.version),
          checkpointNumber: BigInt(row.checkpoint_number),
          slot: Number(row.slot),
          l1ContractAddress: row.l1_contract_address,
        },
        proposal: chicmozL1L2BlockProposedSchema.parse({
          l1ContractAddress: row.l1_contract_address,
          checkpointNumber: row.checkpoint_number,
          l1BlockNumber: row.l1_block_number,
          // The schema reads a string as seconds.
          l1BlockTimestamp: Number(row.l1_block_timestamp),
          l1BlockHash: row.l1_block_hash,
          l1TransactionHash: row.l1_transaction_hash,
          isFinalized: row.is_finalized ?? false,
          archive: row.archive,
        }),
      },
    ]),
  );
};
