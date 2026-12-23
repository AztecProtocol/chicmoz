import { createHash } from "node:crypto";
import { eq, and, isNull, or, sql, type SQL } from "drizzle-orm";
import { type PgColumn } from "drizzle-orm/pg-core";
import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import {
  l1GovernanceProposalsTable,
  l1GovernanceVotesTable,
  l1GovernanceSignalsTable,
  l1GovernancePayloadRoundsTable,
  l1GovernanceConfigurationsTable,
  l1GovernanceProposerHistoryTable,
} from "../../../schema/l1/governance.js";
import { excluded, replacesStoredRow } from "../once-per-log.js";
import type {
  ChicmozL1GovernanceProposed,
  ChicmozL1GovernanceVoteCast,
  ChicmozL1GovernanceProposalExecuted,
  ChicmozL1GovernanceProposalDropped,
  ChicmozL1GovernanceSignalCast,
  ChicmozL1GovernancePayloadSubmittable,
  ChicmozL1GovernancePayloadSubmitted,
  ChicmozL1GovernanceConfigUpdated,
  ChicmozL1GovernanceProposerUpdated,
} from "@chicmoz-pkg/types";

const toNumericString = (value: bigint | string | number | null | undefined) =>
  value === null || value === undefined ? null : value.toString();

const toTimestamp = (value: number | null | undefined) =>
  value === null || value === undefined ? null : new Date(value).getTime();

const proposals = l1GovernanceProposalsTable;

const txHash = proposals.l1TransactionHash;

/**
 * Whether the delivered Proposed copy is of the stored row's log: the same
 * block hash, and transaction hashes that do not differ. A missing one matches,
 * since on one Governance contract a block holds at most one Proposed log per
 * proposal id.
 */
const ofStoredLog = sql`(${excluded(proposals.l1BlockHash)} = ${proposals.l1BlockHash} AND (${excluded(txHash)} IS NULL OR ${txHash} IS NULL OR ${excluded(txHash)} = ${txHash}))`;

/**
 * The copy's value, or the stored one when the copy lacks it and is of the
 * stored row's log: another log's row is another inclusion of the proposal.
 */
const fromCopy = (copyHasValue: boolean, column: PgColumn) =>
  copyHasValue
    ? excluded(column)
    : sql`CASE WHEN ${ofStoredLog} THEN ${column} ELSE ${excluded(column)} END`;

const present = (value: unknown) => value !== null && value !== undefined;

const serializeConfiguration = (configuration: Record<string, unknown> | null) => {
  if (!configuration) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(configuration).map(([key, value]) => [
      key,
      typeof value === "bigint" ? value.toString() : value,
    ]),
  );
};

const requireL1LogPosition = (
  event: Pick<
    ChicmozL1GovernanceVoteCast,
    "l1TransactionHash" | "l1LogIndex" | "proposalId"
  >,
) => {
  if (event.l1TransactionHash === undefined || event.l1TransactionHash === null) {
    throw new Error(`Missing l1TransactionHash for vote ${event.proposalId}`);
  }
  if (event.l1LogIndex === undefined || event.l1LogIndex === null) {
    throw new Error(`Missing l1LogIndex for vote ${event.proposalId}`);
  }
  return {
    l1TransactionHash: event.l1TransactionHash,
    l1LogIndex: event.l1LogIndex,
  };
};

/**
 * A row id that every delivery of one L1 log shares: an RFC 9562 UUIDv8 from
 * the SHA-256 of its transaction hash and log index. On a table keyed by it,
 * a redelivery or the log's pending/finalized second copy is a primary key
 * conflict. Undefined (a random id) when the message lacks either field.
 */
const l1LogRowId = ({
  l1TransactionHash,
  l1LogIndex,
}: {
  l1TransactionHash?: string | null;
  l1LogIndex?: number | null;
}) => {
  if (typeof l1TransactionHash !== "string" || typeof l1LogIndex !== "number") {
    return undefined;
  }
  const bytes = createHash("sha256")
    .update(`${l1TransactionHash.toLowerCase()}:${l1LogIndex}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** A proposal's URI and the metadata found from it, null until a lookup answers. */
export type ProposalUri = {
  proposalId: string;
  uri: string | null;
  metadata: unknown;
};

const proposalUri = {
  proposalId: proposals.proposalId,
  uri: proposals.uri,
  metadata: proposals.metadata,
};

/** The stored metadata, for as long as the row keeps the URI it was found from. */
const metadataUnder = (uri: SQL) =>
  sql`CASE WHEN ${uri} IS NOT DISTINCT FROM ${proposals.uri} THEN ${proposals.metadata} END`;

/** Returns the row as stored, or undefined when the event changed nothing. */
export const storeGovernanceProposed = async (
  event: ChicmozL1GovernanceProposed,
  configuration: Record<string, unknown> | null,
): Promise<ProposalUri | undefined> => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }
  const createdAt = new Date(event.l1BlockTimestamp).getTime();
  const proposalConfiguration = serializeConfiguration(
    (event.configuration as Record<string, unknown> | null | undefined) ?? configuration,
  );

  const uri = fromCopy(present(event.uri), proposals.uri);
  const [stored] = await db()
    .insert(l1GovernanceProposalsTable)
    .values({
      proposalId: event.proposalId.toString(),
      payloadAddress: event.proposalAddress,
      originalPayloadAddress: event.originalPayloadAddress ?? null,
      proposer: event.proposer ?? null,
      governanceProposerAddress: event.governanceProposerAddress ?? null,
      state: event.state ?? "Pending",
      cachedState: event.cachedState ?? "Pending",
      createdAt,
      pendingThrough: toTimestamp(event.pendingThrough),
      activeThrough: toTimestamp(event.activeThrough),
      queuedThrough: toTimestamp(event.queuedThrough),
      executableThrough: toTimestamp(event.executableThrough),
      summedYea: toNumericString(event.summedYea ?? 0n) ?? "0",
      summedNay: toNumericString(event.summedNay ?? 0n) ?? "0",
      snapshotTotalPower: toNumericString(event.snapshotTotalPower),
      votesNeeded: toNumericString(event.votesNeeded),
      configuration: proposalConfiguration,
      uri: event.uri,
      l1BlockNumber: event.l1BlockNumber,
      l1BlockHash: event.l1BlockHash,
      l1BlockTimestamp: event.l1BlockTimestamp,
      l1TransactionHash: event.l1TransactionHash ?? null,
      isFinalized: event.isFinalized,
    })
    .onConflictDoUpdate({
      target: [proposals.proposalId],
      // Each copy reads the snapshot at the chain head when it is published,
      // so within one log each field takes the last delivered value a copy
      // carried. executedAt and droppedAt come from later events and are kept.
      set: {
        payloadAddress: excluded(proposals.payloadAddress),
        originalPayloadAddress: fromCopy(
          present(event.originalPayloadAddress),
          proposals.originalPayloadAddress,
        ),
        proposer: fromCopy(present(event.proposer), proposals.proposer),
        governanceProposerAddress: fromCopy(
          present(event.governanceProposerAddress),
          proposals.governanceProposerAddress,
        ),
        state: fromCopy(present(event.state), proposals.state),
        cachedState: fromCopy(
          present(event.cachedState),
          proposals.cachedState,
        ),
        createdAt: excluded(proposals.createdAt),
        pendingThrough: fromCopy(
          present(event.pendingThrough),
          proposals.pendingThrough,
        ),
        activeThrough: fromCopy(
          present(event.activeThrough),
          proposals.activeThrough,
        ),
        queuedThrough: fromCopy(
          present(event.queuedThrough),
          proposals.queuedThrough,
        ),
        executableThrough: fromCopy(
          present(event.executableThrough),
          proposals.executableThrough,
        ),
        summedYea: fromCopy(present(event.summedYea), proposals.summedYea),
        summedNay: fromCopy(present(event.summedNay), proposals.summedNay),
        snapshotTotalPower: fromCopy(
          present(event.snapshotTotalPower),
          proposals.snapshotTotalPower,
        ),
        votesNeeded: fromCopy(
          present(event.votesNeeded),
          proposals.votesNeeded,
        ),
        configuration: fromCopy(
          present(proposalConfiguration),
          proposals.configuration,
        ),
        uri,
        metadata: metadataUnder(uri),
        l1BlockNumber: excluded(proposals.l1BlockNumber),
        l1BlockHash: excluded(proposals.l1BlockHash),
        l1BlockTimestamp: excluded(proposals.l1BlockTimestamp),
        l1TransactionHash: fromCopy(
          present(event.l1TransactionHash),
          proposals.l1TransactionHash,
        ),
        isFinalized: sql`${excluded(proposals.isFinalized)} OR (${ofStoredLog} AND ${proposals.isFinalized})`,
      },
      setWhere: sql`${ofStoredLog} OR (${replacesStoredRow(proposals, "latest")})`,
    })
    .returning(proposalUri);
  return stored;
};

/**
 * Gives a proposal the URI it lacks. Returns the row when it holds that URI
 * now, and undefined when it has another one or another payload: the URI was
 * read from a payload that a reorg may have replaced since.
 */
export const fillGovernanceProposalUri = async ({
  proposalId,
  payloadAddress,
  uri,
}: {
  proposalId: string;
  payloadAddress: string;
  uri: string;
}): Promise<ProposalUri | undefined> => {
  const [filled] = await db()
    .update(proposals)
    .set({ uri, metadata: metadataUnder(sql`${uri}`) })
    .where(
      and(
        eq(proposals.proposalId, proposalId),
        eq(proposals.payloadAddress, payloadAddress),
        or(isNull(proposals.uri), eq(proposals.uri, uri)),
      ),
    )
    .returning(proposalUri);
  return filled;
};

/** Stores what the lookup of `uri` found, unless the row has changed since. */
export const storeGovernanceProposalMetadata = async ({
  proposalId,
  uri,
  metadata,
}: {
  proposalId: string;
  uri: string;
  metadata: Record<string, unknown>;
}) => {
  await db()
    .update(proposals)
    .set({ metadata })
    .where(
      and(
        eq(proposals.proposalId, proposalId),
        eq(proposals.uri, uri),
        isNull(proposals.metadata),
      ),
    );
};

export const storeGovernanceVoteCast = async (
  event: ChicmozL1GovernanceVoteCast,
) => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }
  const { l1TransactionHash, l1LogIndex } = requireL1LogPosition(event);

  // Insert vote
  await db()
    .insert(l1GovernanceVotesTable)
    .values({
      proposalId: event.proposalId.toString(),
      voter: event.voter,
      support: event.support,
      amount: event.amount.toString(),
      l1BlockNumber: event.l1BlockNumber,
      l1BlockHash: event.l1BlockHash,
      l1BlockTimestamp: event.l1BlockTimestamp,
      l1TransactionHash,
      l1LogIndex,
      isFinalized: event.isFinalized,
    })
    .onConflictDoNothing({
      target: [
        l1GovernanceVotesTable.l1TransactionHash,
        l1GovernanceVotesTable.l1LogIndex,
        l1GovernanceVotesTable.isFinalized,
      ],
    });

  // Prefer the post-vote on-chain proposal snapshot over event-derived addition.
  // This keeps the DB correct across duplicate finalized/non-finalized logs and
  // avoids relying on PostgreSQL bigint, which cannot store Aztec governance power.
  const proposalIdStr = event.proposalId.toString();
  if (event.summedYea !== undefined && event.summedNay !== undefined) {
    await db()
      .update(l1GovernanceProposalsTable)
      .set({
        state: event.state ?? "Active",
        cachedState: event.cachedState ?? "Pending",
        summedYea: event.summedYea.toString(),
        summedNay: event.summedNay.toString(),
        snapshotTotalPower: toNumericString(event.snapshotTotalPower),
        votesNeeded: toNumericString(event.votesNeeded),
      })
      .where(
        eq(l1GovernanceProposalsTable.proposalId, proposalIdStr),
      );
  } else if (event.support) {
    await db()
      .update(l1GovernanceProposalsTable)
      .set({
        summedYea: sql`${l1GovernanceProposalsTable.summedYea} + ${event.amount.toString()}`,
      })
      .where(eq(l1GovernanceProposalsTable.proposalId, proposalIdStr));
  } else {
    await db()
      .update(l1GovernanceProposalsTable)
      .set({
        summedNay: sql`${l1GovernanceProposalsTable.summedNay} + ${event.amount.toString()}`,
      })
      .where(eq(l1GovernanceProposalsTable.proposalId, proposalIdStr));
  }
};

export const storeGovernanceProposalExecuted = async (
  event: ChicmozL1GovernanceProposalExecuted,
) => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }

  const proposalSnapshotUpdate =
    event.summedYea !== undefined && event.summedNay !== undefined
      ? {
          summedYea: event.summedYea.toString(),
          summedNay: event.summedNay.toString(),
          snapshotTotalPower: toNumericString(event.snapshotTotalPower),
          votesNeeded: toNumericString(event.votesNeeded),
        }
      : {};

  await db()
    .update(l1GovernanceProposalsTable)
    .set({
      state: "Executed",
      cachedState: event.cachedState ?? "Executed",
      ...proposalSnapshotUpdate,
      executedAt: new Date(event.l1BlockTimestamp).getTime(),
    })
    .where(
      eq(
        l1GovernanceProposalsTable.proposalId,
        event.proposalId.toString(),
      ),
    );
};

export const storeGovernanceProposalDropped = async (
  event: ChicmozL1GovernanceProposalDropped,
) => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }

  const proposalSnapshotUpdate =
    event.summedYea !== undefined && event.summedNay !== undefined
      ? {
          summedYea: event.summedYea.toString(),
          summedNay: event.summedNay.toString(),
          snapshotTotalPower: toNumericString(event.snapshotTotalPower),
          votesNeeded: toNumericString(event.votesNeeded),
        }
      : {};

  await db()
    .update(l1GovernanceProposalsTable)
    .set({
      state: "Dropped",
      cachedState: event.cachedState ?? "Dropped",
      ...proposalSnapshotUpdate,
      droppedAt: new Date(event.l1BlockTimestamp).getTime(),
    })
    .where(
      eq(
        l1GovernanceProposalsTable.proposalId,
        event.proposalId.toString(),
      ),
    );
};

export const storeGovernanceSignalCast = async (
  event: ChicmozL1GovernanceSignalCast,
) => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }

  // Insert signal
  await db()
    .insert(l1GovernanceSignalsTable)
    .values({
      payloadAddress: event.payloadAddress,
      round: event.round,
      signaler: event.signaler,
      l1BlockNumber: event.l1BlockNumber,
      l1BlockHash: event.l1BlockHash,
      l1BlockTimestamp: event.l1BlockTimestamp,
      l1TransactionHash: event.l1TransactionHash ?? "",
      l1LogIndex: event.l1LogIndex ?? 0,
      isFinalized: event.isFinalized,
    })
    .onConflictDoNothing({
      target: [
        l1GovernanceSignalsTable.l1TransactionHash,
        l1GovernanceSignalsTable.l1LogIndex,
        l1GovernanceSignalsTable.isFinalized,
      ],
    });

  // Recounted from the stored signals, one per log whichever of its copies are
  // stored, so a redelivery or a log's second copy changes nothing.
  const signalCount = sql`(select count(distinct (${l1GovernanceSignalsTable.l1TransactionHash}, ${l1GovernanceSignalsTable.l1LogIndex})) from ${l1GovernanceSignalsTable} where ${and(
    eq(l1GovernanceSignalsTable.payloadAddress, event.payloadAddress),
    eq(l1GovernanceSignalsTable.round, event.round),
  )})`;
  await db()
    .insert(l1GovernancePayloadRoundsTable)
    .values({
      payloadAddress: event.payloadAddress,
      round: event.round,
      signalCount,
    })
    .onConflictDoUpdate({
      target: [
        l1GovernancePayloadRoundsTable.payloadAddress,
        l1GovernancePayloadRoundsTable.round,
      ],
      set: {
        signalCount: sql`excluded.${sql.identifier(l1GovernancePayloadRoundsTable.signalCount.name)}`,
      },
    });
};

export const storeGovernancePayloadSubmittable = async (
  event: ChicmozL1GovernancePayloadSubmittable,
) => {
  await db()
    .update(l1GovernancePayloadRoundsTable)
    .set({ isSubmittable: true })
    .where(
      and(
        eq(
          l1GovernancePayloadRoundsTable.payloadAddress,
          event.payloadAddress,
        ),
        eq(l1GovernancePayloadRoundsTable.round, event.round),
      ),
    );
};

export const storeGovernancePayloadSubmitted = async (
  event: ChicmozL1GovernancePayloadSubmitted,
) => {
  await db()
    .update(l1GovernancePayloadRoundsTable)
    .set({ isSubmitted: true, winningPayload: true })
    .where(
      and(
        eq(
          l1GovernancePayloadRoundsTable.payloadAddress,
          event.payloadAddress,
        ),
        eq(l1GovernancePayloadRoundsTable.round, event.round),
      ),
    );
};

export const storeGovernanceConfigUpdated = async (
  event: ChicmozL1GovernanceConfigUpdated,
) => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }

  await db()
    .insert(l1GovernanceConfigurationsTable)
    .values({
      id: l1LogRowId(event),
      configuration: event.configuration,
      updatedAt: new Date(event.l1BlockTimestamp).getTime(),
      l1BlockNumber: event.l1BlockNumber,
      l1BlockHash: event.l1BlockHash,
      l1BlockTimestamp: event.l1BlockTimestamp,
    })
    .onConflictDoNothing({ target: l1GovernanceConfigurationsTable.id });
};

export const storeGovernanceProposerUpdated = async (
  event: ChicmozL1GovernanceProposerUpdated,
) => {
  if (!event.l1BlockTimestamp) {
    throw new Error("Missing l1BlockTimestamp");
  }

  await db()
    .insert(l1GovernanceProposerHistoryTable)
    .values({
      id: l1LogRowId(event),
      governanceProposerAddress: event.governanceProposerAddress,
      updatedAt: new Date(event.l1BlockTimestamp).getTime(),
      l1BlockNumber: event.l1BlockNumber,
      l1BlockHash: event.l1BlockHash,
      l1BlockTimestamp: event.l1BlockTimestamp,
    })
    .onConflictDoNothing({ target: l1GovernanceProposerHistoryTable.id });
};
