import { relations, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  pgTable,
  primaryKey,
  smallint,
} from "drizzle-orm/pg-core";
import {
  generateEthAddressColumn,
  generateUint256Column,
  generateTimestampColumn,
} from "../utils.js";

export const l1L2ValidatorTable = pgTable("l1_l2_validator", {
  attester: generateEthAddressColumn("attester").primaryKey().notNull(),
  firstSeenAt: generateTimestampColumn("first_seen_at").notNull(),
});

export const l1L2ValidatorRollupAddress = pgTable(
  "l1_l2_validator_rollup_address",
  {
    attesterAddress: generateEthAddressColumn("attester_address")
      .notNull()
      .references(() => l1L2ValidatorTable.attester, { onDelete: "cascade" }),
    rollupAddress: generateEthAddressColumn("rollup_address").notNull(),
    timestamp: generateTimestampColumn("timestamp")
      .notNull()
      .default(sql`EXTRACT(EPOCH FROM NOW()) * 1000`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.attesterAddress, table.timestamp] }),
  }),
);

export const l1L2ValidatorStakeTable = pgTable(
  "l1_l2_validator_stake",
  {
    attesterAddress: generateEthAddressColumn("attester_address")
      .notNull()
      .references(() => l1L2ValidatorTable.attester, { onDelete: "cascade" }),
    stake: generateUint256Column("stake").notNull(),
    timestamp: generateTimestampColumn("timestamp")
      .notNull()
      .default(sql`EXTRACT(EPOCH FROM NOW()) * 1000`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.attesterAddress, table.timestamp] }),
  }),
);

export const l1L2ValidatorStatusTable = pgTable(
  "l1_l2_validator_status",
  {
    attesterAddress: generateEthAddressColumn("attester_address")
      .notNull()
      .references(() => l1L2ValidatorTable.attester, { onDelete: "cascade" }),
    status: smallint("status").notNull(),
    timestamp: generateTimestampColumn("timestamp")
      .notNull()
      .default(sql`EXTRACT(EPOCH FROM NOW()) * 1000`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.attesterAddress, table.timestamp] }),
  }),
);

export const l1L2ValidatorWithdrawerTable = pgTable(
  "l1_l2_validator_withdrawer",
  {
    attesterAddress: generateEthAddressColumn("attester_address")
      .notNull()
      .references(() => l1L2ValidatorTable.attester, { onDelete: "cascade" }),
    withdrawer: generateEthAddressColumn("withdrawer").notNull(),
    timestamp: generateTimestampColumn("timestamp")
      .notNull()
      .default(sql`EXTRACT(EPOCH FROM NOW()) * 1000`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.attesterAddress, table.timestamp] }),
  }),
);

export const l1L2ValidatorProposerTable = pgTable(
  "l1_l2_validator_proposer",
  {
    attesterAddress: generateEthAddressColumn("attester_address")
      .notNull()
      .references(() => l1L2ValidatorTable.attester, { onDelete: "cascade" }),
    proposer: generateEthAddressColumn("proposer").notNull(),
    timestamp: generateTimestampColumn("timestamp")
      .notNull()
      .default(sql`EXTRACT(EPOCH FROM NOW()) * 1000`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.attesterAddress, table.timestamp] }),
  }),
);

/**
 * Each attester's newest L1 read on each rollup, replaced only by a read at a
 * higher finalized height, or the same height read later. Addresses
 * lowercase. The exit columns are all null, or all set when `status` is 2 or
 * 3.
 */
export const l1L2ValidatorL1ReadTable = pgTable(
  "l1_l2_validator_l1_read",
  {
    rollupAddress: generateEthAddressColumn("rollup_address").notNull(),
    attesterAddress: generateEthAddressColumn("attester_address").notNull(),
    /** Set by the first read, never updated. */
    firstObservedAt: generateTimestampColumn("first_observed_at").notNull(),
    observedAt: generateTimestampColumn("observed_at").notNull(),
    l1BlockNumber: bigint("l1_block_number", { mode: "bigint" }).notNull(),
    status: smallint("status").notNull(),
    effectiveBalance: generateUint256Column("effective_balance").notNull(),
    withdrawer: generateEthAddressColumn("withdrawer").notNull(),
    exitAmount: generateUint256Column("exit_amount"),
    exitExitableAt: generateTimestampColumn("exit_exitable_at"),
    exitRecipientOrWithdrawer: generateEthAddressColumn(
      "exit_recipient_or_withdrawer",
    ),
    exitIsRecipient: boolean("exit_is_recipient"),
  },
  (table) => ({
    pk: primaryKey({
      name: "l1_l2_validator_l1_read_pkey",
      columns: [table.rollupAddress, table.attesterAddress],
    }),
  }),
);

/**
 * Each rollup's newest applied roll call (`observed_at`), and the highest
 * finalized height a roll call of it carried, with that roll call's time.
 * Address lowercase.
 */
export const l1L2ValidatorRollCallTable = pgTable("l1_l2_validator_roll_call", {
  rollupAddress: generateEthAddressColumn("rollup_address").primaryKey(),
  observedAt: generateTimestampColumn("observed_at").notNull(),
  l1BlockNumber: bigint("l1_block_number", { mode: "bigint" }),
  l1BlockObservedAt: generateTimestampColumn("l1_block_observed_at"),
});

export const l1l2ValidatorRelations = relations(
  l1L2ValidatorTable,
  ({ many }) => ({
    stakes: many(l1L2ValidatorStakeTable),
    statuses: many(l1L2ValidatorStatusTable),
    withdrawers: many(l1L2ValidatorWithdrawerTable),
    proposers: many(l1L2ValidatorProposerTable),
  }),
);

export const l1L2ValidatorStakeRelations = relations(
  l1L2ValidatorStakeTable,
  ({ one }) => ({
    attester: one(l1L2ValidatorTable, {
      fields: [l1L2ValidatorStakeTable.attesterAddress],
      references: [l1L2ValidatorTable.attester],
    }),
  }),
);

export const l1L2ValidatorStatusRelations = relations(
  l1L2ValidatorStatusTable,
  ({ one }) => ({
    attester: one(l1L2ValidatorTable, {
      fields: [l1L2ValidatorStatusTable.attesterAddress],
      references: [l1L2ValidatorTable.attester],
    }),
  }),
);

export const l1L2ValidatorWithdrawerRelations = relations(
  l1L2ValidatorWithdrawerTable,
  ({ one }) => ({
    attester: one(l1L2ValidatorTable, {
      fields: [l1L2ValidatorWithdrawerTable.attesterAddress],
      references: [l1L2ValidatorTable.attester],
    }),
  }),
);

export const l1L2ValidatorProposerRelations = relations(
  l1L2ValidatorProposerTable,
  ({ one }) => ({
    attester: one(l1L2ValidatorTable, {
      fields: [l1L2ValidatorProposerTable.attesterAddress],
      references: [l1L2ValidatorTable.attester],
    }),
  }),
);
