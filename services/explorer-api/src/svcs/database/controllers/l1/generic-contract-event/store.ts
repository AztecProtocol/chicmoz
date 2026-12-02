import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import { type ChicmozL1GenericContractEvent } from "@chicmoz-pkg/types";
import { type SQL, sql } from "drizzle-orm";
import { l1GenericContractEventTable } from "../../../schema/l1/generic-contract-event.js";
import { excluded } from "../once-per-log.js";

// The latest delivered copy of a log replaces its row: after a reorg, a
// pending copy of the same log can come from another block.
const FROM_COPY = [
  "l1BlockHash",
  "l1BlockNumber",
  "l1BlockTimestamp",
  "eventName",
  "eventArgs",
] as const;
const stored = FROM_COPY.map((key) => l1GenericContractEventTable[key]);
const fromCopy = Object.fromEntries(
  FROM_COPY.map((key) => [key, excluded(l1GenericContractEventTable[key])]),
) as Record<(typeof FROM_COPY)[number], SQL>;
const copyDiffers = sql`(${sql.join(stored, sql`, `)}) IS DISTINCT FROM (${sql.join(stored.map(excluded), sql`, `)})`;

export const store = async (contractEvent: ChicmozL1GenericContractEvent) => {
  if (!contractEvent.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }
  const l1LogIndex: number | null =
    contractEvent.l1LogIndex === undefined || contractEvent.l1LogIndex === null
      ? null
      : Number(contractEvent.l1LogIndex);
  return await db()
    .insert(l1GenericContractEventTable)
    .values({
      l1BlockHash: contractEvent.l1BlockHash,
      l1BlockNumber: contractEvent.l1BlockNumber,
      l1BlockTimestamp: contractEvent.l1BlockTimestamp,
      l1ContractAddress: contractEvent.l1ContractAddress,
      l1TransactionHash: contractEvent.l1TransactionHash,
      l1LogIndex,
      isFinalized: contractEvent.isFinalized,
      eventName: contractEvent.eventName,
      eventArgs: contractEvent.eventArgs,
    })
    .onConflictDoUpdate({
      target: [
        l1GenericContractEventTable.l1TransactionHash,
        l1GenericContractEventTable.l1LogIndex,
        l1GenericContractEventTable.l1ContractAddress,
        l1GenericContractEventTable.isFinalized,
      ],
      set: fromCopy,
      setWhere: copyDiffers,
    });
};
