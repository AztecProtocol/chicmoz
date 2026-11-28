import { type SQL, sql } from "drizzle-orm";

/**
 * The true placement of a seeded chain of `blocks` heights from 1, shaped
 * like testnet: three of four checkpoints hold one block, every fourth 2 to
 * 6; checkpoint n sits in slot 1000 + n + n / 7, so slots rise with gaps.
 * Rows (height, checkpoint_number, index_within_checkpoint, slot).
 */
export const seededPlacement = (blocks: number): SQL => sql`(
  WITH g AS (
    SELECT g, CASE WHEN g % 4 = 0 THEN 2 + (g / 4) % 5 ELSE 1 END AS size
    FROM generate_series(1, ${blocks}::int) g
  ), c AS (
    SELECT g, size, sum(size) OVER (ORDER BY g) - size + 1 AS first_height FROM g
  )
  SELECT (c.first_height + i)::bigint AS height,
         c.g::bigint AS checkpoint_number,
         i::int AS index_within_checkpoint,
         (1000 + c.g + c.g / 7)::bigint AS slot
  FROM c CROSS JOIN LATERAL generate_series(0, c.size - 1) i
  WHERE c.first_height + i <= ${blocks}
)`;

const tag = (prefix: string, version: number, height: SQL) =>
  sql`md5(${`${prefix}:${version}:`}::text || (${height})::text)`;

/**
 * Inserts a linked canonical chain of `blocks` heights from 1 of rollup
 * `version` straight into the tables the checkpoint fill reads, with a
 * finalized proposal under `rollupAddress` for every checkpoint, carrying
 * its last block's archive root. Blocks from height `labelledFrom` on keep
 * their checkpoint fields, as blocks stored after the fields existed do; the
 * others have none. Call after startExplorerApiForTest.
 */
export const seedCheckpointChain = async ({
  version,
  blocks,
  rollupAddress,
  labelledFrom = blocks + 1,
}: {
  version: number;
  blocks: number;
  rollupAddress: string;
  labelledFrom?: number;
}) => {
  const { getDb } = await import("@chicmoz-pkg/postgres-helper");
  const hash = (h: SQL) =>
    sql`'0x' || ${tag("block", version, h)} || ${tag("hash", version, h)}`;
  const root = (h: SQL) =>
    sql`'0x' || ${tag("root", version, h)} || ${tag("tree", version, h)}`;
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`
      CREATE TEMP TABLE seed ON COMMIT DROP AS
      SELECT t.*,
             ${hash(sql`t.height`)} AS hash,
             ${root(sql`t.height`)} AS root,
             ${root(sql`(t.height - 1)`)} AS parent_root,
             ${tag("header", version, sql`t.height`)}::uuid AS header_id
      FROM ${seededPlacement(blocks)} t`);
    await tx.execute(sql`
      INSERT INTO "l2Block" (hash, height, version, "orphan_hasOrphanedParent", checkpoint_number, index_within_checkpoint)
      SELECT hash, height, ${version}, false,
             CASE WHEN height >= ${labelledFrom} THEN checkpoint_number END,
             CASE WHEN height >= ${labelledFrom} THEN index_within_checkpoint END
      FROM seed`);
    await tx.execute(sql`
      INSERT INTO header (id, block_hash, total_fees, total_mana_used, sponge_blob_hash)
      SELECT header_id, hash, 0, 0, '0x00' FROM seed`);
    await tx.execute(sql`
      INSERT INTO global_variables (header_id, chain_id, version, block_number, slot_number, timestamp, coinbase, fee_recipient)
      SELECT header_id, 31337, ${version}, height, slot, 1700000000 + height,
             '0x' || repeat('0', 40), '0x' || repeat('0', 64)
      FROM seed`);
    await tx.execute(sql`
      INSERT INTO archive (root, next_available_leaf_index, block_hash)
      SELECT root, height, hash FROM seed`);
    await tx.execute(sql`
      INSERT INTO last_archive (root, next_available_leaf_index, header_id)
      SELECT parent_root, height - 1, header_id FROM seed`);
    await tx.execute(sql`
      INSERT INTO l1_l2_block_proposed (l1_contract_address, l2_block_number, l1_block_number, l1_block_hash, l1_transaction_hash, l1_block_timestamp, is_finalized, archive)
      SELECT DISTINCT ON (checkpoint_number)
             ${rollupAddress}, checkpoint_number, 10000 + checkpoint_number, hash, hash, 1700000000000 + checkpoint_number, true, root
      FROM seed
      ORDER BY checkpoint_number, height DESC`);
  });
};
