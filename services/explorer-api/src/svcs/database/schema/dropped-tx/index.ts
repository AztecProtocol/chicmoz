import { HexString } from "@chicmoz-pkg/types";
import { pgTable, varchar } from "drizzle-orm/pg-core";
import { generateTimestampColumn } from "../utils.js";

/** The drop reason of a tx whose block left the chain. */
export const ORPHANED = "orphaned";

export const droppedTx = pgTable("dropped_tx", {
  txHash: varchar("tx_hash").notNull().$type<HexString>().primaryKey(),
  createdAsPendingAt: generateTimestampColumn(
    "created_as_pending_at",
  ).notNull(),
  droppedAt: generateTimestampColumn("dropped_at").notNull(),
  dropReason: varchar("drop_reason"),
});
