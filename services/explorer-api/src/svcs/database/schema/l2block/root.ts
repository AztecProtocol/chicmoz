import { HexString } from "@chicmoz-pkg/types";
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import {
  generateBoundedIntegerColumn,
  generateTreeTable,
  generateTimestampColumn,
} from "../utils.js";

export const l2Block = pgTable(
  "l2Block",
  {
    hash: varchar("hash").primaryKey().notNull().$type<HexString>(),
    height: bigint("height", { mode: "bigint" }).notNull(),
    version: generateBoundedIntegerColumn("version").notNull(),
    orphan_timestamp: generateTimestampColumn("orphan_timestamp"),
    orphan_hasOrphanedParent: boolean("orphan_hasOrphanedParent"),
    // Every writer sets both or neither; nothing in the database checks it.
    checkpointNumber: bigint("checkpoint_number", { mode: "bigint" }),
    indexWithinCheckpoint: integer("index_within_checkpoint"),
  },
  (t) => ({
    heightIdx: index("height_idx").on(t.height),
    versionIdx: index("l2block_version_idx").on(t.version),
    heightVersionIdx: index("l2block_height_version_idx").on(
      t.height,
      t.version,
    ),
    orphanTimestampIdx: index("orphan_timestamp_idx")
      .on(t.orphan_timestamp)
      .where(sql`${t.orphan_timestamp} IS NOT NULL`),
    heightOrphanIdx: index("height_orphan_idx").on(
      t.height,
      t.orphan_timestamp,
    ),
    // A chain change demotes a height's canonical block before it promotes
    // another there; a statement that would leave two fails the change.
    oneCanonicalPerHeightIdx: uniqueIndex(
      "l2block_one_canonical_per_height_idx",
    )
      .on(t.version, t.height)
      .where(sql`${t.orphan_timestamp} IS NULL`),
    canonicalCheckpointIdx: index("l2block_canonical_checkpoint_idx")
      .on(t.version, t.checkpointNumber, t.indexWithinCheckpoint)
      .where(sql`${t.orphan_timestamp} IS NULL`),
  }),
);

export const archive = generateTreeTable(
  "archive",
  varchar("block_hash")
    .notNull()
    .references(() => l2Block.hash, { onDelete: "cascade" }),
  "archive_block_hash_idx",
  "archive_root_idx",
);
