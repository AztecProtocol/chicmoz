import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  type ChicmozL1ValidatorL1Event,
  type ChicmozL1ValidatorL1Events,
  type ChicmozL1ValidatorLatestL1Event,
  L1_VALIDATOR_QUEUE_EVENTS_MAX,
  L1_VALIDATOR_STATE_EVENTS_MAX,
  chicmozL1ValidatorL1EventSchema,
  chicmozL1ValidatorLatestL1EventSchema,
  ethAddressSchema,
} from "@chicmoz-pkg/types";
import {
  type SQL,
  and,
  between,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { type z } from "zod";
import { L2_NETWORK_ID } from "../../../../../environment.js";
import {
  finalizedQueueEvent,
  finalizedRollupUpdate,
  finalizedStateEvent,
  l1EventAttester,
  l1GenericContractEventTable as event,
} from "../../../schema/l1/generic-contract-event.js";
import { l1L2ValidatorRollupAddress } from "../../../schema/l1/l2-validator.js";
import { getL2ChainInfo } from "../../l2/index.js";

const RECIPIENT_EVENTS = new Set(["WithdrawInitiated", "WithdrawFinalized"]);
const { amount, counterparty, l1TransactionHash } =
  chicmozL1ValidatorL1EventSchema.shape;

const emitter = sql`lower(${event.l1ContractAddress})`;

// Bounded in SQL, so an oversized value never leaves the database; never a
// JSON number, which rows stored before integers travelled as decimal
// strings may hold wrapped.
const stringArg = (key: "amount" | "recipient" | "withdrawer" | "instance", maxLength: number) => {
  const arg = sql.raw(`'${key}'`);
  return sql<string | null>`CASE WHEN jsonb_typeof(${event.eventArgs}->${arg}) = 'string' AND length(${event.eventArgs}->>${arg}) <= ${sql.raw(String(maxLength))} THEN ${event.eventArgs}->>${arg} END`;
};

const columns = {
  eventName: event.eventName,
  l1BlockNumber: event.l1BlockNumber,
  l1BlockTimestamp: event.l1BlockTimestamp,
  l1TransactionHash: event.l1TransactionHash,
  l1LogIndex: event.l1LogIndex,
  l1ContractAddress: event.l1ContractAddress,
  isFinalized: event.isFinalized,
  amount: stringArg("amount", 77),
  recipient: stringArg("recipient", 42),
  withdrawer: stringArg("withdrawer", 42),
};

type Row = {
  eventName: string;
  l1BlockNumber: bigint;
  l1BlockTimestamp: number;
  l1TransactionHash: string | null;
  l1LogIndex: number | null;
  l1ContractAddress: string;
  isFinalized: boolean;
  amount: string | null;
  recipient: string | null;
  withdrawer: string | null;
};

// The generic store takes any bigint; a row outside these bounds is left out
// before the caps and the ordering, so it can neither fail the answer nor
// displace a valid row.
const servable = and(
  gte(event.l1BlockNumber, 0n),
  between(event.l1BlockTimestamp, 0, Number.MAX_SAFE_INTEGER),
  or(
    isNull(event.l1LogIndex),
    between(event.l1LogIndex, 0, Number.MAX_SAFE_INTEGER),
  ),
);

const newestFirst = [
  desc(event.l1BlockNumber),
  sql`${event.l1LogIndex} DESC NULLS LAST`,
];

const isAddress = (value: unknown): value is string =>
  ethAddressSchema.safeParse(value).success;

const valid = <T>(schema: z.ZodType<T>, value: unknown): T | undefined => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const toEvent = (row: Row): ChicmozL1ValidatorL1Event =>
  chicmozL1ValidatorL1EventSchema.parse({
    eventName: row.eventName,
    l1BlockNumber: row.l1BlockNumber,
    l1BlockTimestamp: row.l1BlockTimestamp,
    l1TransactionHash: valid(l1TransactionHash, row.l1TransactionHash) ?? null,
    l1LogIndex: row.l1LogIndex,
    l1ContractAddress: row.l1ContractAddress.toLowerCase(),
    isFinalized: row.isFinalized,
    amount: valid(amount, row.amount),
    counterparty: valid(
      counterparty,
      RECIPIENT_EVENTS.has(row.eventName) ? row.recipient : row.withdrawer,
    ),
  });

/** Lowercase. */
const getKnownRollups = async (): Promise<string[]> => {
  const chainInfo = await getL2ChainInfo(L2_NETWORK_ID);
  const registry = chainInfo?.l1ContractAddresses.registryAddress;
  const [rollCallRollups, registryRollups] = await Promise.all([
    db()
      .selectDistinct({ address: l1L2ValidatorRollupAddress.rollupAddress })
      .from(l1L2ValidatorRollupAddress),
    !isAddress(registry)
      ? []
      : db()
          .select({ address: stringArg("instance", 42) })
          .from(event)
          .where(
            and(
              eq(emitter, registry.toLowerCase()),
              finalizedRollupUpdate(event),
            ),
          ),
  ]);
  const candidates: unknown[] = [
    chainInfo?.l1ContractAddresses.rollupAddress,
    ...rollCallRollups.map(({ address }) => address),
    ...registryRollups.map(({ address }) => address),
  ];
  return [
    ...new Set(
      candidates.filter(isAddress).map((address) => address.toLowerCase()),
    ),
  ];
};

const newest = async (
  where: SQL | undefined,
  cap: number,
): Promise<{ events: ChicmozL1ValidatorL1Event[]; truncated: boolean }> => {
  const rows: Row[] = await db()
    .select(columns)
    .from(event)
    .where(where)
    .orderBy(...newestFirst)
    .limit(cap + 1);
  return {
    events: rows.slice(0, cap).map(toEvent),
    truncated: rows.length > cap,
  };
};

const byNewest = (
  a: ChicmozL1ValidatorL1Event,
  b: ChicmozL1ValidatorL1Event,
): number => {
  if (a.l1BlockNumber !== b.l1BlockNumber) {
    return a.l1BlockNumber > b.l1BlockNumber ? -1 : 1;
  }
  // NULLS LAST, as the queries order: a served log index is never negative.
  return (b.l1LogIndex ?? -1) - (a.l1LogIndex ?? -1);
};

/** `attester` must be lowercase. */
export async function getValidatorL1Events(
  attester: string,
): Promise<ChicmozL1ValidatorL1Events> {
  const known = await getKnownRollups();
  if (known.length === 0) {
    return { events: [], truncated: { state: false, queue: false } };
  }
  const ofAttester = (kind: SQL) =>
    and(
      eq(l1EventAttester(event), attester),
      kind,
      inArray(emitter, known),
      servable,
    );
  const [state, queue] = await Promise.all([
    newest(ofAttester(finalizedStateEvent(event)), L1_VALIDATOR_STATE_EVENTS_MAX),
    newest(ofAttester(finalizedQueueEvent(event)), L1_VALIDATOR_QUEUE_EVENTS_MAX),
  ]);
  return {
    events: [...state.events, ...queue.events].sort(byNewest),
    truncated: { state: state.truncated, queue: queue.truncated },
  };
}

/** `attesters` must be lowercase. */
export async function getLatestStakingEvents(
  attesters: string[],
): Promise<ChicmozL1ValidatorLatestL1Event[]> {
  const known = await getKnownRollups();
  if (known.length === 0 || attesters.length === 0) {
    return [];
  }
  const attester = l1EventAttester(event);
  const rows = await db()
    .selectDistinctOn([attester], {
      ...columns,
      attester: sql<string>`${attester}`,
    })
    .from(event)
    .where(
      and(
        inArray(attester, attesters),
        finalizedStateEvent(event),
        inArray(emitter, known),
        servable,
      ),
    )
    .orderBy(attester, ...newestFirst);
  return rows.map((row) =>
    chicmozL1ValidatorLatestL1EventSchema.parse({
      ...toEvent(row),
      attester: row.attester,
    }),
  );
}
