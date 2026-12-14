import { and, count, eq, notInArray, sql } from "drizzle-orm";
import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type SeededClass,
  classPath,
  rawArtifact,
  readClassRow,
  seedClass,
} from "./support/contracts.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import {
  type SeededJob,
  compileResult,
  deliverCompileResult,
  readJob,
  seedJob,
} from "./support/source-verification.js";

type MessageBus = typeof import("../../src/svcs/message-bus/index.js");

vi.mock("../../src/svcs/message-bus/index.js", async (importOriginal) => {
  const actual = await importOriginal<MessageBus>();
  return { ...actual, publishMessage: vi.fn(actual.publishMessage) };
});

const publishCalls = async () => {
  const { publishMessage } = await import(
    "../../src/svcs/message-bus/index.js"
  );
  return vi.mocked(publishMessage).mock.calls;
};

const jobsOf = async ({ contractClassId, version }: SeededClass) => {
  const { controllers } = await import("../../src/svcs/database/index.js");
  return controllers.l2Contract.getSourceVerificationJobsByContractClass(
    contractClassId,
    version,
  );
};

// Every request in this file comes from one socket address, as through one
// reverse proxy; only the header tells the clients apart. Each test uses its
// own addresses.
const ADDRESS_HEADER = "X-Test-Client-Address";
const DEADLINE_MINUTES = 60;
const DEADLINE_SECONDS = DEADLINE_MINUTES * 60;
// Non-ASCII, so the stored digests pin the key to its UTF-8 bytes.
const DIGEST_KEY = `${randomBytes(32).toString("base64")}é`;

const digestOf = (requester: string) =>
  createHmac("sha256", DIGEST_KEY).update(requester).digest("hex");

// source_verification_jobs as the release before requester_digest declares
// it; that release must keep running against the migrated schema.
const previousReleaseJobs = async () => {
  const { sourceVerificationFailureStageEnum, sourceVerificationStatusEnum } =
    await import("../../src/svcs/database/schema/l2contract/index.js");
  return pgTable("source_verification_jobs", {
    id: uuid("id").primaryKey().defaultRandom(),
    contractClassId: text("contract_class_id").notNull(),
    version: integer("version").notNull(),
    githubUrl: text("github_url").notNull(),
    gitRef: text("git_ref"),
    subPath: text("sub_path"),
    aztecVersion: text("aztec_version"),
    commitHash: text("commit_hash"),
    clientIp: text("client_ip"),
    status: sourceVerificationStatusEnum("status").notNull().default("PENDING"),
    error: text("error"),
    failureStage: sourceVerificationFailureStageEnum("failure_stage"),
    compileOutput: text("compile_output"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  });
};

const controllers = async () =>
  (await import("../../src/svcs/database/index.js")).controllers.l2Contract;

describe("source verification request limits", () => {
  let api: ExplorerApiForTest;
  let unverified: SeededClass;
  const body = { githubUrl: "https://github.com/example/token" };

  // An array sends the header once per value.
  const submit = (clientAddress?: string | string[]) => {
    const req = api.request.post(`${classPath(unverified)}/verify-source`);
    return (
      clientAddress === undefined
        ? req
        : req.set({ [ADDRESS_HEADER]: clientAddress })
    ).send(body);
  };

  const statusOf = (job: SeededJob) =>
    api.request.get(`${classPath(unverified)}/verify-source/${job.jobId}`);

  beforeAll(async () => {
    process.env.CLIENT_ADDRESS_HEADER = ADDRESS_HEADER;
    process.env.CLIENT_ADDRESS_HEADER_FORMAT = "ip:port";
    process.env.SOURCE_VERIFICATION_DEADLINE_MINUTES = String(DEADLINE_MINUTES);
    process.env.CLIENT_ADDRESS_DIGEST_KEY = DIGEST_KEY;
    api = await startExplorerApiForTest();
    unverified = await seedClass(rawArtifact("auth_contract-Auth"));
  });

  beforeEach(async () => {
    const { publishMessage } = await import(
      "../../src/svcs/message-bus/index.js"
    );
    vi.mocked(publishMessage).mockClear();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("limits each client behind one proxy by the address its header carries, without its port", async () => {
    const first = "203.0.113.10";
    // Sent unbracketed with the port appended, as some edges send IPv6.
    const second = "2001:db8:a:b::7";

    for (const port of [40001, 40002, 40003]) {
      expect((await submit(`${first}:${port}`)).status).toBe(202);
    }
    expect((await submit(`${first}:40004`)).status).toBe(429);
    expect((await submit(`${second}:51034`)).status).toBe(202);
  });

  it("accepts three of the simultaneous requests one client sends", async () => {
    const client = "203.0.113.50";

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) => submit(`${client}:${40001 + i}`)),
    );

    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual(
      [202, 202, 202, 429, 429, 429, 429, 429],
    );
    const accepted = responses
      .filter(({ status }) => status === 202)
      .map(({ body }) => (body as { jobId: string }).jobId)
      .sort();
    const recorded = (await jobsOf(unverified))
      .filter(({ requesterDigest }) => requesterDigest === digestOf(client))
      .map(({ id }) => id)
      .sort();
    const published = (await publishCalls())
      .map(([, payload]) => (payload as { jobId: string }).jobId)
      .sort();
    expect(recorded).toEqual(accepted);
    expect(published).toEqual(accepted);
  });

  it("records a request under its client's keyed digest, with the address in no column", async () => {
    const created = await submit("203.0.113.40:40001");
    expect(created.status).toBe(202);

    const job = await readJob((created.body as { jobId: string }).jobId);

    expect(job.requesterDigest).toBe(digestOf("203.0.113.40"));
    expect(job.clientIp).toBeNull();
    expect(JSON.stringify(job)).not.toContain("203.0.113.40");
  });

  it("takes the previous release's insert and count, and the start-up clear removes the addresses it stored, keeping updated_at and skipping held rows", async () => {
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const db = getDb();
    const t = await previousReleaseJobs();
    const address = "198.51.100.23";
    const free = randomUUID();
    const held = randomUUID();

    for (const id of [free, held]) {
      await db.insert(t).values({
        id,
        ...unverified,
        githubUrl: body.githubUrl,
        gitRef: null,
        subPath: null,
        aztecVersion: null,
        clientIp: address,
        status: "PENDING",
      });
    }
    const [counted] = await db
      .select({ jobs: count() })
      .from(t)
      .where(
        and(
          eq(t.clientIp, address),
          notInArray(t.status, ["VERIFIED", "FAILED"]),
          sql`${t.createdAt} > localtimestamp - make_interval(mins => ${DEADLINE_MINUTES}::int)`,
        ),
      );
    expect(counted?.jobs).toBe(2);
    // Older than any timestamp the clear could write.
    await db
      .update(t)
      .set({ updatedAt: sql`localtimestamp - interval '1 hour'` })
      .where(eq(t.id, free));
    const { updatedAt } = await readJob(free);
    const { clearStoredClientAddresses } = await controllers();

    // Waiting on the held row would never end: its holder awaits the clear.
    await db.transaction(async (tx) => {
      await tx.select({ id: t.id }).from(t).where(eq(t.id, held)).for("update");
      expect(await clearStoredClientAddresses()).toBe(1);
    });
    expect((await readJob(held)).clientIp).toBe(address);
    expect(await clearStoredClientAddresses()).toBe(1);

    const cleared = await readJob(free);
    expect(cleared.clientIp).toBeNull();
    expect(cleared.updatedAt).toEqual(updatedAt);
    expect((await readJob(held)).clientIp).toBeNull();
  });

  it("refuses a request whose client address header is absent, repeated or malformed, creating no job", async () => {
    const jobsBefore = await jobsOf(unverified);

    for (const clientAddress of [
      undefined,
      ["203.0.113.20:40001", "203.0.113.21:40001"],
      "203.0.113.20",
      "unknown",
    ]) {
      const res = await submit(clientAddress);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "The request does not identify the client's address.",
      });
    }

    expect(await jobsOf(unverified)).toEqual(jobsBefore);
    expect(await publishCalls()).toEqual([]);
  });

  it("stops counting a request toward its requester's limit once it is older than the deadline", async () => {
    const clientAddress = "203.0.113.30:40001";
    const created = await submit(clientAddress);
    expect(created.status).toBe(202);
    const { requesterDigest } = await readJob(
      (created.body as { jobId: string }).jobId,
    );
    for (let i = 0; i < 3; i++) {
      await seedJob(unverified, {
        requesterDigest,
        secondsAgo: DEADLINE_SECONDS + 60,
      });
    }

    expect((await submit(clientAddress)).status).toBe(202);
    await seedJob(unverified, {
      requesterDigest,
      secondsAgo: DEADLINE_SECONDS - 60,
    });
    expect((await submit(clientAddress)).status).toBe(429);
  });

  it("answers an unfinished request older than the deadline as failed by timeout, and a finished one as stored", async () => {
    const expired = await seedJob(unverified, {
      status: "VERIFYING",
      secondsAgo: DEADLINE_SECONDS + 60,
    });
    const current = await seedJob(unverified, {
      secondsAgo: DEADLINE_SECONDS - 60,
    });
    const verified = await seedJob(unverified, {
      status: "VERIFIED",
      secondsAgo: DEADLINE_SECONDS + 60,
    });
    const failed = await seedJob(unverified, {
      status: "FAILED",
      error: "Compilation failed",
      secondsAgo: DEADLINE_SECONDS + 60,
    });

    const expiredRes = await statusOf(expired);
    const currentRes = await statusOf(current);

    expect(expiredRes.status).toBe(200);
    expect(expiredRes.body).toMatchObject({
      id: expired.jobId,
      status: "FAILED",
      failureStage: "TIMEOUT",
      error: `Verification did not finish within ${DEADLINE_MINUTES} minutes of the request. Submit it again.`,
    });
    expect(currentRes.body).toMatchObject({
      id: current.jobId,
      status: "COMPILING",
      failureStage: null,
      error: null,
    });
    expect((await statusOf(verified)).body).toMatchObject({
      status: "VERIFIED",
      failureStage: null,
      error: null,
    });
    expect((await statusOf(failed)).body).toMatchObject({
      status: "FAILED",
      failureStage: null,
      error: "Compilation failed",
    });
  });

  it("drops a compile result that arrives after the deadline", async () => {
    const file = "claim_contract-Claim";
    const late = await seedClass(rawArtifact(file));
    const job = await seedJob(late, { secondsAgo: DEADLINE_SECONDS + 60 });

    await deliverCompileResult(
      compileResult(job, JSON.stringify(rawArtifact(file))),
    );

    expect((await readJob(job.jobId)).status).toBe("COMPILING");
    expect((await readClassRow(late)).sourceCodeUrl).toBeNull();
  });

  // Readers report the deadline at its end; writers stop 10 s earlier, so a
  // passing write has committed before any reader can answer TIMEOUT.
  it("refuses job writes in the last seconds before the deadline, while the job still reads as unfinished", async () => {
    const db = await controllers();
    const closing = await seedJob(unverified, {
      secondsAgo: DEADLINE_SECONDS - 5,
    });
    const open = await seedJob(unverified, {
      secondsAgo: DEADLINE_SECONDS - 60,
    });
    const toVerifying = ({ jobId }: SeededJob) =>
      db.updateSourceVerificationJobStatus({ jobId, status: "VERIFYING" });

    expect(await toVerifying(closing)).toEqual({ updated: false });
    expect(
      await db.storeVerifiedSource({
        jobId: closing.jobId,
        ...unverified,
        sourceCode: [{ path: "src/main.nr", content: "contract Auth {}" }],
        sourceCodeUrl: "https://github.com/example/token",
      }),
    ).toEqual({ written: false });
    expect((await readClassRow(unverified)).sourceCodeUrl).toBeNull();
    // Read after the writes: had the test stalled past the deadline, this fails.
    expect((await db.getSourceVerificationJob(closing.jobId))?.expired).toBe(
      false,
    );
    expect(await toVerifying(open)).toEqual({ updated: true });
  });
});
