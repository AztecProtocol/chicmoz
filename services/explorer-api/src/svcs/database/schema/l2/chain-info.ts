import {
  bigint,
  integer,
  jsonb,
  pgTable,
  varchar,
  timestamp,
} from "drizzle-orm/pg-core";
import { l2NetworkIdDbEnum } from "../utils.js";

export const l2ChainInfoTable = pgTable("l2_chain_info", {
  l2NetworkId: l2NetworkIdDbEnum("l2_network_id").primaryKey().notNull(),
  l1ChainId: integer("l1_chain_id").notNull(),
  rollupVersion: bigint("rollup_version", {
    mode: "bigint",
  }).notNull(),
  stakingAssetSymbol: varchar("staking_asset_symbol"),
  stakingAssetDecimals: integer("staking_asset_decimals"),
  feeJuiceSymbol: varchar("fee_juice_symbol"),
  feeJuiceDecimals: integer("fee_juice_decimals"),
  epochDuration: integer("epoch_duration"),
  // The rollup's slot timing, with the rollup it was read for (its address
  // lower-cased, and its version): a writer that changes the rollup without
  // knowing these columns leaves them describing the rollup they were read for.
  slotDuration: integer("slot_duration"),
  genesisTime: bigint("genesis_time", { mode: "number" }),
  slotTimingRollupAddress: varchar("slot_timing_rollup_address", {
    length: 42,
  }),
  slotTimingRollupVersion: bigint("slot_timing_rollup_version", {
    mode: "bigint",
  }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  l1ContractAddresses: jsonb("l1_contract_addresses").notNull(),
  protocolContractAddresses: jsonb("protocol_contract_addresses").notNull(),
});
