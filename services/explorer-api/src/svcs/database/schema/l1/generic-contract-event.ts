import {
  L1_VALIDATOR_QUEUE_EVENT_NAMES,
  L1_VALIDATOR_STATE_EVENT_NAMES,
} from "@chicmoz-pkg/types";
import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { generateEthAddressColumn, generateTimestampColumn } from "../utils.js";

// Unescaped: for the compile-time name lists only.
const eventNameIn = (names: readonly string[]): SQL =>
  sql.raw(names.map((name) => `'${name}'`).join(","));

export const l1GenericContractEventTable = pgTable(
  "l1_generic_contract_event",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    l1BlockHash: varchar("l1_block_hash").notNull(),
    l1BlockNumber: bigint("l1_block_number", { mode: "bigint" }).notNull(),
    l1BlockTimestamp: generateTimestampColumn("l1_block_timestamp").notNull(),
    l1ContractAddress: generateEthAddressColumn(
      "l1_contract_address",
    ).notNull(),
    l1TransactionHash: varchar("l1_transaction_hash"),
    l1LogIndex: bigint("l1_log_index", { mode: "number" }),
    isFinalized: boolean("is_finalized").notNull().default(false),
    eventName: varchar("event_name").notNull(),
    eventArgs: jsonb("event_args"),
  },
  (table) => ({
    l1GenericEventLogUnique: uniqueIndex("l1_generic_event_log_unique").on(
      table.l1TransactionHash,
      table.l1LogIndex,
      table.l1ContractAddress,
      table.isFinalized,
    ),
    stateAttesterIdx: index("l1_generic_event_state_attester_idx")
      .on(
        l1EventAttester(table),
        table.l1BlockNumber.desc(),
        table.l1LogIndex.desc().nullsLast(),
      )
      .where(finalizedStateEvent(table)),
    queueAttesterIdx: index("l1_generic_event_queue_attester_idx")
      .on(
        l1EventAttester(table),
        table.l1BlockNumber.desc(),
        table.l1LogIndex.desc().nullsLast(),
      )
      .where(finalizedQueueEvent(table)),
    registryRollupIdx: index("l1_generic_event_registry_rollup_idx")
      .on(sql`lower(${table.l1ContractAddress})`)
      .where(finalizedRollupUpdate(table)),
  }),
);

type EventColumns = Record<
  "eventArgs" | "eventName" | "isFinalized",
  AnyPgColumn
>;

/**
 * The `attester` argument, lowercase, as the attester indexes key it. Cut at
 * 43 characters: an oversized value then fits a B-tree key, and only a
 * 42-character value can equal an address.
 */
export function l1EventAttester(table: EventColumns): SQL {
  return sql`lower(left(${table.eventArgs}->>'attester', 43))`;
}

// SQL literals rather than parameters, so the partial indexes above stay
// eligible under generic plans too.
export function finalizedStateEvent(table: EventColumns): SQL {
  return sql`${table.eventName} IN (${eventNameIn(L1_VALIDATOR_STATE_EVENT_NAMES)}) AND ${table.isFinalized}`;
}

export function finalizedQueueEvent(table: EventColumns): SQL {
  return sql`${table.eventName} IN (${eventNameIn(L1_VALIDATOR_QUEUE_EVENT_NAMES)}) AND ${table.isFinalized}`;
}

export function finalizedRollupUpdate(table: EventColumns): SQL {
  return sql`${table.eventName} = 'CanonicalRollupUpdated' AND ${table.isFinalized}`;
}
