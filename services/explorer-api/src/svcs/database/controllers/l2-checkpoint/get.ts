import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  CHECKPOINT_BLOCKS_MAX,
  CHECKPOINT_OTHER_PROPOSALS_MAX,
  CHECKPOINT_PROOFS_MAX,
  type ChicmozL2Checkpoint,
  type ChicmozL2CheckpointBlock,
  type ChicmozL2CheckpointOtherProposal,
  type ChicmozL2CheckpointProposal,
  type ChicmozL2CheckpointSummary,
  type HexString,
  chicmozL2CheckpointProposalSchema,
  chicmozL2CheckpointSchema,
} from "@chicmoz-pkg/types";
import { type SQL, sql } from "drizzle-orm";
import { L2_NETWORK_ID } from "../../../../environment.js";
import { logger } from "../../../../logger.js";
import { l2ChainInfoTable } from "../../schema/l2/chain-info.js";
import {
  archive,
  body,
  globalVariables,
  header,
  l1L2BlockProposedTable,
  l2Block,
  lastArchive,
  txEffect,
} from "../../schema/l2block/index.js";
import { getCurrentRollupVersionNumber } from "../l2/chain-info/rollup-version-cache.js";
import { canonicalNativeStatus, getTips } from "../l2/tips.js";
import { getLatestBlockRollupVersion } from "../l2block/get-latest.js";
import {
  type DbReader,
  MATCH_ORDER,
  MAX_BLOCKS_PER_CHECKPOINT,
  currentRollupAddress,
} from "./matched-block.js";
import { getCheckpointProofs } from "./proofs.js";

/** A checkpoint number some stored canonical block carries, and the block its blocks are read down from. */
export type CheckpointHead = {
  checkpointNumber: bigint;
  /** More canonical blocks carry the number than a checkpoint response lists: its labels are not trusted. */
  untrusted: boolean;
  /** The matched block, or while none matches the highest labelled block read. */
  hash: HexString;
  slot: number;
  epochDuration: number | null;
  /** The matched block's archive root and proposal. */
  archiveRoot: string | null;
  proposal: ChicmozL2CheckpointProposal | null;
};

type HeadRow = {
  checkpoint_number: string;
  untrusted: boolean;
  anchor_hash: HexString;
  slot: string;
  epoch_duration: number | null;
  archive: string | null;
  l1_contract_address: string | null;
  l1_block_number: string | null;
  l1_block_hash: string | null;
  l1_transaction_hash: string | null;
  l1_block_timestamp: string | null;
  is_finalized: boolean | null;
};

/** The rollup version the block routes read. */
export const checkpointRollupVersion = async (): Promise<number | null> =>
  (await getCurrentRollupVersionNumber()) ?? getLatestBlockRollupVersion();

/**
 * The head of each number of `numbers` (a FROM item `q(n)`) that a canonical
 * block of `version` carries, highest number first. Up to 257 blocks of a
 * number are read; the matched block is the one whose archive root a
 * proposal of the number carries under the current rollup (`MATCH_ORDER`
 * among several), and none is matched when more than 256 carry the number.
 */
export const readCheckpointHeads = async (
  dbTx: DbReader,
  version: number,
  numbers: SQL,
): Promise<CheckpointHead[]> => {
  // Each lookup is a LATERAL with a LIMIT, which the planner keeps as one
  // index probe per row: never a join that scans a whole table.
  const { rows } = await dbTx.execute<HeadRow>(sql`
    SELECT q.n::text AS checkpoint_number, t.untrusted,
      coalesce(t.matched_hash, lab.top_hash) AS anchor_hash, ag.slot_number::text AS slot,
      (SELECT ci.epoch_duration FROM ${l2ChainInfoTable} ci WHERE ci.l2_network_id = ${L2_NETWORK_ID}) AS epoch_duration,
      m.archive, m.l1_contract_address, m.l1_block_number::text AS l1_block_number, m.l1_block_hash,
      m.l1_transaction_hash, m.l1_block_timestamp::text AS l1_block_timestamp, m.is_finalized
    FROM ${numbers}
    CROSS JOIN LATERAL (
      SELECT count(*) AS labelled,
        (array_agg(c.hash ORDER BY c.height DESC))[1] AS top_hash,
        (array_agg(c.hash ORDER BY ${MATCH_ORDER})
          FILTER (WHERE p.l1_block_number IS NOT NULL))[1] AS matched_hash
      FROM (
        -- The order is the checkpoint index's, so that index serves the read
        -- also before the column has statistics.
        SELECT l.hash, l.height FROM ${l2Block} l
        WHERE l.version = ${version} AND l.checkpoint_number = q.n AND l.orphan_timestamp IS NULL
        ORDER BY l.index_within_checkpoint
        LIMIT ${CHECKPOINT_BLOCKS_MAX + 1}
      ) c
      LEFT JOIN LATERAL (
        SELECT a.root FROM ${archive} a WHERE a.block_hash = c.hash LIMIT 1
      ) ca ON true
      LEFT JOIN LATERAL (
        SELECT pp.is_finalized, pp.l1_block_number FROM ${l1L2BlockProposedTable} pp
        WHERE pp.l2_block_number = q.n AND pp.archive = ca.root
          AND lower(pp.l1_contract_address) = ${currentRollupAddress}
        LIMIT 1
      ) p ON true
    ) lab
    CROSS JOIN LATERAL (
      SELECT lab.labelled > ${CHECKPOINT_BLOCKS_MAX} AS untrusted,
        CASE WHEN lab.labelled <= ${CHECKPOINT_BLOCKS_MAX} THEN lab.matched_hash END AS matched_hash
    ) t
    CROSS JOIN LATERAL (
      SELECT h.id FROM ${header} h WHERE h.block_hash = coalesce(t.matched_hash, lab.top_hash) LIMIT 1
    ) ah
    CROSS JOIN LATERAL (
      SELECT gv.slot_number FROM ${globalVariables} gv WHERE gv.header_id = ah.id LIMIT 1
    ) ag
    LEFT JOIN LATERAL (
      SELECT pp.* FROM ${archive} a
      CROSS JOIN LATERAL (
        SELECT pp.* FROM ${l1L2BlockProposedTable} pp
        WHERE pp.l2_block_number = q.n AND pp.archive = a.root
        LIMIT 1
      ) pp
      WHERE a.block_hash = t.matched_hash
      LIMIT 1
    ) m ON true
    WHERE lab.labelled > 0
    ORDER BY q.n DESC
  `);
  return rows.map((row) => ({
    checkpointNumber: BigInt(row.checkpoint_number),
    untrusted: row.untrusted,
    hash: row.anchor_hash,
    slot: Number(row.slot),
    epochDuration: row.epoch_duration,
    archiveRoot: row.archive,
    proposal:
      row.archive === null
        ? null
        : chicmozL2CheckpointProposalSchema.parse({
            l1ContractAddress: row.l1_contract_address,
            l1BlockNumber: row.l1_block_number,
            l1BlockHash: row.l1_block_hash,
            l1TransactionHash: row.l1_transaction_hash,
            l1BlockTimestamp: Number(row.l1_block_timestamp),
            isFinalized: row.is_finalized ?? false,
          }),
  }));
};

type MemberRow = {
  checkpoint_number: string;
  hash: HexString;
  height: string;
  index_within_checkpoint: number | null;
  timestamp: string;
  tx_count: number;
};

/**
 * The blocks of each head's checkpoint, lowest first: the head and the
 * canonical blocks below it that carry its number, in its slot and linked to
 * it block by block. From a matched block the walk covers the 72 heights a
 * block read looks up across, so every listed block shows the proposal; from
 * an unmatched head, the response's cap.
 */
export const readCheckpointMembers = async (
  dbTx: DbReader,
  version: number,
  heads: readonly CheckpointHead[],
): Promise<Map<bigint, ChicmozL2CheckpointBlock[]>> => {
  const members = new Map<bigint, ChicmozL2CheckpointBlock[]>(
    heads.map((head) => [head.checkpointNumber, []]),
  );
  if (heads.length === 0) {
    return members;
  }
  const values = sql.join(
    heads.map(
      (head) =>
        sql`(${head.checkpointNumber}::bigint, ${head.hash}::varchar, ${
          head.proposal ? MAX_BLOCKS_PER_CHECKPOINT : CHECKPOINT_BLOCKS_MAX
        }::int)`,
    ),
    sql`, `,
  );
  // One step per height down from the head, each lookup a LATERAL with a
  // LIMIT. A broken link or another slot ends the walk: along a chain, slots
  // never decrease with height.
  const { rows } = await dbTx.execute<MemberRow>(sql`
    WITH RECURSIVE run AS (
      SELECT a.n, a.bound, s.hash, s.height, s.checkpoint_number, s.index_within_checkpoint,
        sg.slot_number AS slot, sg.timestamp, sl.root AS last_archive_root, 1 AS depth
      FROM (VALUES ${values}) AS a(n, hash, bound)
      CROSS JOIN LATERAL (
        SELECT l.hash, l.height, l.checkpoint_number, l.index_within_checkpoint FROM ${l2Block} l
        WHERE l.hash = a.hash LIMIT 1
      ) s
      CROSS JOIN LATERAL (SELECT h.id FROM ${header} h WHERE h.block_hash = s.hash LIMIT 1) sh
      CROSS JOIN LATERAL (
        SELECT gv.slot_number, gv.timestamp FROM ${globalVariables} gv WHERE gv.header_id = sh.id LIMIT 1
      ) sg
      LEFT JOIN LATERAL (
        SELECT la.root FROM ${lastArchive} la WHERE la.header_id = sh.id LIMIT 1
      ) sl ON true
      UNION ALL
      SELECT r.n, r.bound, b.hash, b.height, b.checkpoint_number, b.index_within_checkpoint,
        r.slot, bg.timestamp, bl.root, r.depth + 1
      FROM run r
      CROSS JOIN LATERAL (
        SELECT l.hash, l.height, l.checkpoint_number, l.index_within_checkpoint FROM ${l2Block} l
        WHERE l.version = ${version} AND l.height = r.height - 1 AND l.orphan_timestamp IS NULL
        LIMIT 1
      ) b
      CROSS JOIN LATERAL (SELECT ar.root FROM ${archive} ar WHERE ar.block_hash = b.hash LIMIT 1) ba
      CROSS JOIN LATERAL (SELECT h.id FROM ${header} h WHERE h.block_hash = b.hash LIMIT 1) bh
      CROSS JOIN LATERAL (
        SELECT gv.slot_number, gv.timestamp FROM ${globalVariables} gv WHERE gv.header_id = bh.id LIMIT 1
      ) bg
      LEFT JOIN LATERAL (
        SELECT la.root FROM ${lastArchive} la WHERE la.header_id = bh.id LIMIT 1
      ) bl ON true
      WHERE r.depth < r.bound AND ba.root = r.last_archive_root AND bg.slot_number = r.slot
    )
    SELECT run.n::text AS checkpoint_number, run.hash, run.height::text AS height,
      run.index_within_checkpoint, run.timestamp::text AS timestamp, tc.tx_count
    FROM run
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS tx_count FROM ${txEffect} te
      WHERE te.body_id = (SELECT bo.id FROM ${body} bo WHERE bo.block_hash = run.hash LIMIT 1)
    ) tc
    WHERE run.checkpoint_number = run.n
    ORDER BY run.n DESC, run.height
  `);
  for (const row of rows) {
    members.get(BigInt(row.checkpoint_number))?.push({
      height: BigInt(row.height),
      hash: row.hash,
      indexWithinCheckpoint: row.index_within_checkpoint,
      txCount: row.tx_count,
      timestamp: Number(row.timestamp),
    });
  }
  return members;
};

type OtherProposalRow = {
  archive: string;
  l1_block_number: string;
  l1_transaction_hash: string | null;
};

/** The proposals of the number under the current rollup whose archive root no canonical block of `version` carries, newest first. */
const readOtherProposals = async (
  dbTx: DbReader,
  version: number,
  checkpointNumber: bigint,
): Promise<ChicmozL2CheckpointOtherProposal[]> => {
  const { rows } = await dbTx.execute<OtherProposalRow>(sql`
    SELECT p.archive, p.l1_block_number::text AS l1_block_number, p.l1_transaction_hash
    FROM ${l1L2BlockProposedTable} p
    LEFT JOIN LATERAL (
      SELECT true AS carried FROM ${archive} a
      CROSS JOIN LATERAL (
        SELECT 1 FROM ${l2Block} l
        WHERE l.hash = a.block_hash AND l.version = ${version} AND l.orphan_timestamp IS NULL
        LIMIT 1
      ) canonical
      WHERE a.root = p.archive
      LIMIT 1
    ) c ON true
    WHERE p.l2_block_number = ${checkpointNumber}::bigint
      AND lower(p.l1_contract_address) = ${currentRollupAddress}
      AND c.carried IS NULL
    ORDER BY p.l1_block_number DESC, p.archive
    LIMIT ${CHECKPOINT_OTHER_PROPOSALS_MAX}
  `);
  return rows.map((row) => ({
    archive: row.archive,
    l1BlockNumber: BigInt(row.l1_block_number),
    l1TransactionHash: row.l1_transaction_hash,
  }));
};

/** Logs, once per read, the numbers whose labels are not trusted. */
export const reportUntrusted = (heads: readonly CheckpointHead[]) => {
  const untrusted = heads.filter((head) => head.untrusted);
  if (untrusted.length > 0) {
    logger.error(
      `Checkpoint ${untrusted.map((head) => head.checkpointNumber).join(", ")}: more than ${CHECKPOINT_BLOCKS_MAX} canonical blocks carry each number; no L1 data is shown for it`,
    );
  }
};

export const summaryOf = (
  head: CheckpointHead,
  blocks: readonly ChicmozL2CheckpointBlock[],
  tips: Awaited<ReturnType<typeof getTips>>,
): ChicmozL2CheckpointSummary => {
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  if (!first || !last) {
    throw new Error(
      `Checkpoint ${head.checkpointNumber}: its head block ${head.hash} was not read`,
    );
  }
  return {
    checkpointNumber: head.checkpointNumber,
    slot: head.slot,
    epoch:
      head.epochDuration === null
        ? null
        : Math.floor(head.slot / head.epochDuration),
    status: canonicalNativeStatus(last.height, tips),
    firstBlock: first.height,
    lastBlock: last.height,
    blockCount: blocks.length,
    archiveRoot: head.archiveRoot,
    proposedOnL1: head.proposal,
  };
};

/**
 * One checkpoint of the current rollup version, read in one snapshot; null
 * when no stored canonical block carries the number.
 */
export const getCheckpoint = async (
  checkpointNumber: bigint,
): Promise<ChicmozL2Checkpoint | null> => {
  const version = await checkpointRollupVersion();
  if (version === null) {
    return null;
  }
  const read = await db().transaction(
    async (dbTx) => {
      const [head] = await readCheckpointHeads(
        dbTx,
        version,
        sql`(VALUES (${checkpointNumber}::bigint)) AS q(n)`,
      );
      if (!head) {
        return null;
      }
      const blocks =
        (await readCheckpointMembers(dbTx, version, [head])).get(
          head.checkpointNumber,
        ) ?? [];
      const [proofs = []] = head.proposal
        ? await getCheckpointProofs(
            dbTx,
            [
              {
                version,
                checkpointNumber: head.checkpointNumber,
                slot: head.slot,
                l1ContractAddress: head.proposal.l1ContractAddress,
              },
            ],
            CHECKPOINT_PROOFS_MAX,
          )
        : [];
      const otherProposals = head.untrusted
        ? []
        : await readOtherProposals(dbTx, version, head.checkpointNumber);
      return { head, blocks, proofs, otherProposals };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  if (!read) {
    return null;
  }
  reportUntrusted([read.head]);
  return chicmozL2CheckpointSchema.parse({
    ...summaryOf(read.head, read.blocks, await getTips()),
    blocks: read.blocks,
    proofs: read.proofs.map((proof) => ({
      proverId: proof.proverId,
      lastCheckpointNumber: proof.checkpointNumber,
      l1BlockNumber: proof.l1BlockNumber,
      l1BlockHash: proof.l1BlockHash,
      l1BlockTimestamp: proof.l1BlockTimestamp,
      l1TransactionHash: proof.l1TransactionHash,
      isFinalized: proof.isFinalized,
    })),
    otherProposals: read.otherProposals,
  });
};
