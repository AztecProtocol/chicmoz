import { getDb as db } from "@chicmoz-pkg/postgres-helper";
import type {
  SourceVerificationFailureStage,
  SourceVerificationStatus,
} from "@chicmoz-pkg/types";
import {
  TransactionRollbackError,
  and,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  sql,
} from "drizzle-orm";
import { SOURCE_VERIFICATION_DEADLINE_MINUTES } from "../../../../environment.js";
import {
  l2ContractClassRegistered,
  sourceVerificationJobs,
} from "../../schema/l2contract/index.js";

// created_at is a timestamp without time zone that DEFAULT now() writes in
// the session's time zone, so ages are taken in SQL on that clock, never
// against a JS Date.
const deadline = () =>
  sql`make_interval(mins => ${SOURCE_VERIFICATION_DEADLINE_MINUTES}::int)`;

const unfinishedStatus = () =>
  notInArray(sourceVerificationJobs.status, ["VERIFIED", "FAILED"]);

/** Created less than the deadline ago, as of the reading transaction's start. */
const withinDeadline = () =>
  sql`${sourceVerificationJobs.createdAt} > localtimestamp - ${deadline()}`;

// A finished job's status is final: a late or repeated result changes nothing.
// Writers stop 10 s before readers report the deadline passed and read the
// clock when the row is checked, so a write that passes commits before any
// reader answers TIMEOUT for that job unless it commits more than 10 s after
// that check.
const unfinishedJob = (jobId: string) =>
  and(
    eq(sourceVerificationJobs.id, jobId),
    unfinishedStatus(),
    sql`${sourceVerificationJobs.createdAt} > clock_timestamp()::timestamp - ${deadline()} + interval '10 seconds'`,
  );

// Advisory lock class of one requester's submissions; it differs from the
// chain lock's and the migrator's.
const REQUESTER_LOCK_CLASS = 1_702_133_587;

/**
 * Records the job as PENDING unless `requester` already has `limit`
 * unfinished jobs within the deadline. Returns whether a job was inserted.
 * `requester` is a digest from `requesterDigest`, as stored in
 * requester_digest.
 *
 * Under READ COMMITTED the count, a statement after the requester's lock is
 * granted, sees every job an earlier holder committed. Each call holds one
 * pooled connection and needs no other, so waiters cannot keep the holder
 * from finishing; `lock_timeout` bounds each lock wait.
 */
export const createSourceVerificationJobWithinLimit = ({
  limit,
  id,
  contractClassId,
  version,
  githubUrl,
  gitRef,
  subPath,
  requester,
}: {
  limit: number;
  id: string;
  contractClassId: string;
  version: number;
  githubUrl: string;
  gitRef?: string;
  subPath?: string;
  requester: string;
}): Promise<boolean> =>
  db().transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${REQUESTER_LOCK_CLASS}::int4, hashtext(${requester}))`,
      );
      const [row] = await tx
        .select({ jobs: count() })
        .from(sourceVerificationJobs)
        .where(
          and(
            eq(sourceVerificationJobs.requesterDigest, requester),
            unfinishedStatus(),
            withinDeadline(),
          ),
        );
      if ((row?.jobs ?? 0) >= limit) {
        return false;
      }
      await tx.insert(sourceVerificationJobs).values({
        id,
        contractClassId,
        version,
        githubUrl,
        gitRef: gitRef ?? null,
        subPath: subPath ?? null,
        aztecVersion: null,
        requesterDigest: requester,
        status: "PENDING",
      });
      return true;
    },
    { isolationLevel: "read committed" },
  );

/**
 * Clears the client addresses earlier releases stored in client_ip, keeping
 * updated_at, which orders a class's verified jobs. Rows another transaction
 * holds are skipped, left for the next call. Returns how many it cleared.
 */
export const clearStoredClientAddresses = async (): Promise<number> => {
  const stored = db()
    .select({ id: sourceVerificationJobs.id })
    .from(sourceVerificationJobs)
    .where(isNotNull(sourceVerificationJobs.clientIp))
    .for("update", { skipLocked: true });
  const { rowCount } = await db()
    .update(sourceVerificationJobs)
    .set({
      clientIp: null,
      updatedAt: sql`${sourceVerificationJobs.updatedAt}`,
    })
    .where(inArray(sourceVerificationJobs.id, stored));
  return rowCount ?? 0;
};

/**
 * The job as stored, with `expired` set when it is unfinished and older than
 * the deadline: it is then over, whatever `status` says.
 */
export const getSourceVerificationJob = async (
  jobId: string,
): Promise<
  (typeof sourceVerificationJobs.$inferSelect & { expired: boolean }) | null
> => {
  const result = await db()
    .select({
      ...getTableColumns(sourceVerificationJobs),
      expired: sql<boolean>`(${unfinishedStatus()}) and not (${withinDeadline()})`,
    })
    .from(sourceVerificationJobs)
    .where(eq(sourceVerificationJobs.id, jobId))
    .limit(1);
  return result.length > 0 ? result[0] : null;
};

export const getSourceVerificationJobsByContractClass = async (
  contractClassId: string,
  version: number,
): Promise<Array<typeof sourceVerificationJobs.$inferSelect>> => {
  return db()
    .select()
    .from(sourceVerificationJobs)
    .where(
      and(
        eq(sourceVerificationJobs.contractClassId, contractClassId),
        eq(sourceVerificationJobs.version, version),
      ),
    );
};

export const updateSourceVerificationJobStatus = async ({
  jobId,
  status,
  error,
  commitHash,
  aztecVersion,
  failureStage,
  compileOutput,
}: {
  jobId: string;
  status: SourceVerificationStatus;
  error?: string;
  commitHash?: string;
  aztecVersion?: string;
  failureStage?: SourceVerificationFailureStage;
  compileOutput?: string;
}): Promise<{ updated: boolean }> => {
  const updateValues: Record<string, unknown> = {
    status,
    error: error ?? null,
    failureStage: failureStage ?? null,
    compileOutput: compileOutput ?? null,
  };
  if (commitHash !== undefined) {
    updateValues.commitHash = commitHash;
  }
  if (aztecVersion !== undefined) {
    updateValues.aztecVersion = aztecVersion;
  }
  const updated = await db()
    .update(sourceVerificationJobs)
    .set(updateValues)
    .where(unfinishedJob(jobId))
    .returning({ id: sourceVerificationJobs.id });
  return { updated: updated.length > 0 };
};

const NUL = String.fromCharCode(0);

/**
 * Stores a class's verified source and marks its job VERIFIED, both or
 * neither: nothing is written when the class already has source or the job
 * has finished or passed its write cutoff. NUL characters are dropped from each file's content, since a
 * jsonb value cannot hold U+0000 (a UTF-16 text file has one after every
 * ASCII letter). Database errors propagate.
 */
export const storeVerifiedSource = async ({
  jobId,
  contractClassId,
  version,
  sourceCode,
  sourceCodeUrl,
  sourceCodeCommitHash,
  aztecVersion,
}: {
  jobId: string;
  contractClassId: string;
  version: number;
  sourceCode: Array<{ path: string; content: string }>;
  sourceCodeUrl: string;
  sourceCodeCommitHash?: string;
  aztecVersion?: string;
}): Promise<{ written: boolean }> => {
  try {
    return await db().transaction(async (tx) => {
      const stored = await tx
        .update(l2ContractClassRegistered)
        .set({
          sourceCode: sourceCode.map(({ path, content }) => ({
            path,
            content: content.replaceAll(NUL, ""),
          })),
          sourceCodeUrl,
          sourceCodeCommitHash: sourceCodeCommitHash ?? null,
        })
        .where(
          and(
            eq(l2ContractClassRegistered.contractClassId, contractClassId),
            eq(l2ContractClassRegistered.version, version),
            isNull(l2ContractClassRegistered.sourceCodeUrl),
          ),
        )
        .returning({ contractClassId: l2ContractClassRegistered.contractClassId });
      if (stored.length === 0) {
        return { written: false };
      }
      const verified = await tx
        .update(sourceVerificationJobs)
        .set({
          status: "VERIFIED",
          error: null,
          failureStage: null,
          compileOutput: null,
          ...(sourceCodeCommitHash !== undefined
            ? { commitHash: sourceCodeCommitHash }
            : {}),
          ...(aztecVersion !== undefined ? { aztecVersion } : {}),
        })
        .where(unfinishedJob(jobId))
        .returning({ id: sourceVerificationJobs.id });
      if (verified.length === 0) {
        tx.rollback();
      }
      return { written: true };
    });
  } catch (error) {
    if (error instanceof TransactionRollbackError) {
      return { written: false };
    }
    throw error;
  }
};

export const getContractClassSourceCode = async (
  contractClassId: string,
  version: number,
): Promise<{
  sourceCode: Array<{ path: string; content: string }> | null;
  sourceCodeUrl: string | null;
  sourceCodeCommitHash: string | null;
  gitRef: string | null;
  aztecVersion: string | null;
}> => {
  const result = await db()
    .select({
      sourceCode: l2ContractClassRegistered.sourceCode,
      sourceCodeUrl: l2ContractClassRegistered.sourceCodeUrl,
      sourceCodeCommitHash: l2ContractClassRegistered.sourceCodeCommitHash,
      gitRef: sourceVerificationJobs.gitRef,
      aztecVersion: sourceVerificationJobs.aztecVersion,
    })
    .from(l2ContractClassRegistered)
    .leftJoin(
      sourceVerificationJobs,
      and(
        eq(sourceVerificationJobs.contractClassId, contractClassId),
        eq(sourceVerificationJobs.version, version),
        eq(sourceVerificationJobs.status, "VERIFIED"),
      ),
    )
    .where(
      and(
        eq(l2ContractClassRegistered.contractClassId, contractClassId),
        eq(l2ContractClassRegistered.version, version),
      ),
    )
    .orderBy(
      desc(sourceVerificationJobs.updatedAt),
      desc(sourceVerificationJobs.createdAt),
    )
    .limit(1);
  if (result.length === 0) {
    return {
      sourceCode: null,
      sourceCodeUrl: null,
      sourceCodeCommitHash: null,
      gitRef: null,
      aztecVersion: null,
    };
  }
  return {
    sourceCode: result[0].sourceCode ?? null,
    sourceCodeUrl: result[0].sourceCodeUrl ?? null,
    sourceCodeCommitHash: result[0].sourceCodeCommitHash ?? null,
    gitRef: result[0].gitRef ?? null,
    aztecVersion: result[0].aztecVersion ?? null,
  };
};
