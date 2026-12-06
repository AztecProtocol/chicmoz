import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  MIGRATION_LOCK_SQL,
  MIGRATION_UNLOCK_SQL,
  parseDownFile,
  reversibleDownFile,
} from "@chicmoz-pkg/postgres-helper";
import pg from "pg";
import { inject, it } from "vitest";
import {
  appliedMigrations,
  createDatabase,
  dumpSchema,
  migrateDir,
} from "./postgres.js";
import { REPO_ROOT } from "./repo.js";
import { attach } from "./stack.js";

const stack = attach(inject("harnessStack"));
const MIGRATOR = join(
  REPO_ROOT,
  "packages",
  "postgres-helper",
  "build",
  "index.js",
);

const credentials = (database: string) => ({
  host: stack.env.POSTGRES_IP,
  port: Number(stack.env.POSTGRES_PORT),
  user: stack.env.POSTGRES_ADMIN,
  password: stack.env.POSTGRES_PASSWORD,
  database,
});

const WHEN = 1_700_000_000_000;

/** The down file of the one migration that `writeMigrations` writes. */
const DOWN_FILE = reversibleDownFile(
  WHEN,
  `DROP TABLE IF EXISTS "applied_first";
ALTER TABLE "contended" DROP COLUMN IF EXISTS "added";`,
);

/** A migrations folder whose one migration creates a table, then needs an ACCESS EXCLUSIVE lock on `contended`. */
const writeMigrations = (parent: string) => {
  mkdirSync(join(parent, "migrations", "meta"), { recursive: true });
  const tag = "0000_alter_contended";
  writeFileSync(
    join(parent, "migrations", "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [
        {
          idx: 0,
          version: "7",
          when: WHEN,
          tag,
          breakpoints: true,
        },
      ],
    }),
  );
  writeFileSync(
    join(parent, "migrations", `${tag}.sql`),
    [
      `CREATE TABLE "applied_first" ("id" integer);`,
      `ALTER TABLE "contended" ADD COLUMN "added" integer;`,
    ].join("\n--> statement-breakpoint\n"),
  );
};

/** Runs `runMigrations()` from the built package in `cwd`, as a service's migrate entrypoint does. */
const startMigrator = (cwd: string, env: Record<string, string>) => {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runMigrations } from ${JSON.stringify(pathToFileURL(MIGRATOR).href)}; await runMigrations();`,
    ],
    { cwd, env, timeout: 120_000 },
  );
  let output = "";
  const append = (chunk: Buffer) => (output += chunk.toString());
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });

  /** Resolves with `pattern`'s first match in the output and when it was seen; rejects if the child exits first or `ms` pass. */
  const matched = (pattern: RegExp, ms: number) =>
    new Promise<{ at: number; match: RegExpExecArray }>((resolve, reject) => {
      const check = () => {
        const match = pattern.exec(output);
        if (match) {
          stop();
          resolve({ at: performance.now(), match });
        }
      };
      const fail = (why: string) => () => {
        stop();
        reject(new Error(`${why} before ${pattern}:\n${output}`));
      };
      const exited = fail("migrator exited");
      const deadline = setTimeout(fail(`${ms} ms passed`), ms);
      const stop = () => {
        clearTimeout(deadline);
        child.stdout.off("data", check);
        child.stderr.off("data", check);
        child.off("close", exited);
      };
      child.stdout.on("data", check);
      child.stderr.on("data", check);
      child.on("close", exited);
      check();
    });

  return { child, exit, matched, output: () => output };
};

/** The child gets only these variables, so an inherited TOTAL_DB_RESET or PGOPTIONS never reaches it. */
const migratorEnv = (db: string, extra: Record<string, string>) => ({
  PATH: process.env.PATH ?? "",
  POSTGRES_IP: stack.env.POSTGRES_IP,
  POSTGRES_PORT: stack.env.POSTGRES_PORT,
  POSTGRES_ADMIN: stack.env.POSTGRES_ADMIN,
  POSTGRES_PASSWORD: stack.env.POSTGRES_PASSWORD,
  POSTGRES_DB_NAME: db,
  ...extra,
});

/** Sets up `db` and its migrations folder, and holds a client open on it for the test. */
const prepare = async (db: string) => {
  if (!existsSync(MIGRATOR)) {
    throw new Error(
      `${relative(REPO_ROOT, MIGRATOR)} is missing; run yarn build:packages first`,
    );
  }
  await createDatabase(stack, db);
  const cwd = join(stack.runDir, db);
  writeMigrations(cwd);
  const probe = new pg.Pool({ ...credentials(db), max: 1 });
  const holder = new pg.Client(credentials(db));
  await holder.connect();
  return { cwd, probe, holder };
};

/** The pid of a session in `db` waiting on a lock while running a query LIKE `pattern`, polled for up to 30 s. */
const lockWaiter = async (probe: pg.Pool, db: string, pattern: string) => {
  for (let i = 0; i < 600; i++) {
    const { rows } = await probe.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = $1 AND wait_event_type = 'Lock' AND query LIKE $2`,
      [db, pattern],
    );
    if (rows.length > 0) {
      return rows[0].pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
};

it.concurrent(
  "bounds a lock wait at 10 s that PGOPTIONS cannot lift, applies nothing, and applies the migration on a retry once the lock is free",
  async ({ expect }) => {
    const db = "migrator_lock_timeout";
    const { cwd, probe, holder } = await prepare(db);
    let migrator: ReturnType<typeof startMigrator> | undefined;
    try {
      await holder.query(`CREATE TABLE "contended" ("id" integer)`);
      // An open read holds ACCESS SHARE on the table until it commits.
      await holder.query("BEGIN");
      await holder.query(`SELECT * FROM "contended"`);

      const started = performance.now();
      migrator = startMigrator(
        cwd,
        migratorEnv(db, { PGOPTIONS: "-c lock_timeout=0" }),
      );
      const retrying = migrator.matched(
        /Attempt 2: lock_timeout 10s, backend (\d+)\n/,
        60_000,
      );
      // Also awaited below; handled here so a test that fails first leaves no unhandled rejection.
      retrying.catch(() => undefined);
      const [first, timedOut] = await Promise.all([
        migrator.matched(
          /Attempt 1: lock_timeout 10s, backend (\d+)\n/,
          45_000,
        ),
        migrator.matched(
          /Attempt 1 failed: a lock wait passed lock_timeout/,
          45_000,
        ),
      ]);
      // On the parent's clock from the spawn: buffered output can delay a line, never advance it.
      expect(timedOut.at - started).toBeGreaterThanOrEqual(9_000);
      expect(timedOut.at - started).toBeLessThan(30_000);

      expect(await appliedMigrations(stack, db)).toEqual([]);
      const before = await probe.query(
        `SELECT to_regclass('public.applied_first') AS t`,
      );
      expect(before.rows).toEqual([{ t: null }]);

      await holder.query("COMMIT");
      const retry = await retrying;
      // The retry waits 5 s after the 10 s lock wait, so queued traffic drains first.
      expect(retry.at - started).toBeGreaterThanOrEqual(14_000);
      // A failed attempt's session is closed, so the retry runs on a new one.
      expect(retry.match[1]).not.toBe(first.match[1]);
      expect(await migrator.exit, migrator.output()).toBe(0);
      expect(await appliedMigrations(stack, db)).toHaveLength(1);
      const after = await probe.query(
        `SELECT to_regclass('public.applied_first') AS t,
              (SELECT count(*)::int FROM information_schema.columns
                WHERE table_name = 'contended' AND column_name = 'added') AS added`,
      );
      expect(after.rows).toEqual([{ t: "applied_first", added: 1 }]);
    } finally {
      migrator?.child.kill();
      await holder.end();
      await probe.end();
      writeFileSync(join(stack.runDir, `${db}.log`), migrator?.output() ?? "");
    }
  },
);

it.concurrent(
  "fails the run and keeps both schemas when TOTAL_DB_RESET fails part-way",
  async ({ expect }) => {
    const db = "migrator_reset";
    const { cwd, probe, holder } = await prepare(db);
    let migrator: ReturnType<typeof startMigrator> | undefined;
    try {
      // The journal's watermark covers the folder's migration, so a migrate after a half reset would skip it.
      await probe.query(`
      CREATE TABLE "keep_me" ("id" integer);
      CREATE SCHEMA "drizzle";
      CREATE TABLE "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
      INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ('applied', 1700000000000);
    `);
      const journal = await appliedMigrations(stack, db);
      // Dropping schema drizzle, the reset's last step, waits behind this read.
      await holder.query("BEGIN");
      await holder.query(`SELECT * FROM "drizzle"."__drizzle_migrations"`);

      migrator = startMigrator(
        cwd,
        migratorEnv(db, { TOTAL_DB_RESET: "true" }),
      );
      const waiting = await lockWaiter(probe, db, "DROP SCHEMA%");
      expect(waiting, migrator.output()).toBeDefined();
      // Not a lock timeout, so the run fails rather than retries.
      await probe.query("SELECT pg_cancel_backend($1)", [waiting]);
      expect(await migrator.exit, migrator.output()).toBe(1);
      expect(migrator.output()).toContain(
        "canceling statement due to user request",
      );

      await holder.query("COMMIT");
      expect(await appliedMigrations(stack, db)).toEqual(journal);
      const kept = await probe.query(
        `SELECT to_regclass('public.keep_me') AS t`,
      );
      expect(kept.rows).toEqual([{ t: "keep_me" }]);
    } finally {
      migrator?.child.kill();
      await holder.end();
      await probe.end();
      writeFileSync(join(stack.runDir, `${db}.log`), migrator?.output() ?? "");
    }
  },
);

it.concurrent(
  "fails the run, rather than crashing, when the server ends its session mid-attempt",
  async ({ expect }) => {
    const db = "migrator_terminated";
    const { cwd, probe, holder } = await prepare(db);
    let migrator: ReturnType<typeof startMigrator> | undefined;
    try {
      await holder.query(`CREATE TABLE "contended" ("id" integer)`);
      await holder.query("BEGIN");
      await holder.query(`SELECT * FROM "contended"`);

      migrator = startMigrator(cwd, migratorEnv(db, {}));
      const waiting = await lockWaiter(probe, db, "%ALTER TABLE%");
      expect(waiting, migrator.output()).toBeDefined();
      await probe.query("SELECT pg_terminate_backend($1)", [waiting]);

      expect(await migrator.exit, migrator.output()).toBe(1);
      expect(migrator.output()).toContain("🐘 Migrator connection failed");
      expect(migrator.output()).not.toContain("Unhandled 'error' event");
    } finally {
      migrator?.child.kill();
      await holder.end();
      await probe.end();
      writeFileSync(join(stack.runDir, `${db}.log`), migrator?.output() ?? "");
    }
  },
);

/** Sets up `db` with the one migration applied, and holds a client open on it for the test. */
const prepareApplied = async (db: string) => {
  const prepared = await prepare(db);
  await prepared.holder.query(`CREATE TABLE "contended" ("id" integer)`);
  await migrateDir(stack, db, join(prepared.cwd, "migrations"), db);
  return prepared;
};

// `for` rather than `each`: it passes the test context, whose `expect` a concurrent test needs.
it.concurrent.for(["read committed", "repeatable read"])(
  "makes a down file wait for a migrator holding the lock, then refuse on the newer migration it committed (session default %s)",
  async (isolation, { expect }) => {
    expect(parseDownFile(DOWN_FILE, WHEN).kind).toBe("reversible");
    const db = `down_waits_${isolation.replace(" ", "_")}`;
    const { probe, holder } = await prepareApplied(db);
    const down = new pg.Client(credentials(db));
    await down.connect();
    try {
      await holder.query(MIGRATION_LOCK_SQL);
      await down.query(`SET default_transaction_isolation = '${isolation}'`);
      const ran = down.query(DOWN_FILE);
      // Awaited below; handled here so a test that fails first leaves no unhandled rejection.
      ran.catch(() => undefined);
      expect(
        await lockWaiter(probe, db, "%pg_advisory_xact_lock%"),
      ).toBeDefined();

      // What a migrator does under the lock: commit a newer migration, then let go.
      await holder.query(
        `INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('newer', ${WHEN + 1})`,
      );
      const schema = await dumpSchema(stack, db);
      const journal = await appliedMigrations(stack, db);
      await holder.query(MIGRATION_UNLOCK_SQL);

      await expect(ran).rejects.toThrow(/a newer migration is applied/);
      expect(await dumpSchema(stack, db)).toBe(schema);
      expect(await appliedMigrations(stack, db)).toEqual(journal);
    } finally {
      await down.end();
      await holder.end();
      await probe.end();
    }
  },
);

it.concurrent(
  "makes the built migrator wait for an open down file, then apply the migration again rather than skip it",
  async ({ expect }) => {
    const db = "migrator_waits_for_down";
    const { cwd, probe, holder } = await prepareApplied(db);
    const applied = await appliedMigrations(stack, db);
    let migrator: ReturnType<typeof startMigrator> | undefined;
    try {
      // The down file up to its COMMIT: the open transaction holds the lock and has deleted the row.
      await holder.query(DOWN_FILE.replace(/COMMIT;\s*$/, ""));
      migrator = startMigrator(cwd, migratorEnv(db, {}));
      expect(
        await lockWaiter(probe, db, "%pg_advisory_lock%"),
        migrator.output(),
      ).toBeDefined();
      await holder.query("COMMIT");

      expect(await migrator.exit, migrator.output()).toBe(0);
      expect(await appliedMigrations(stack, db)).toEqual(applied);
      const after = await probe.query(
        `SELECT to_regclass('public.applied_first') AS t`,
      );
      expect(after.rows).toEqual([{ t: "applied_first" }]);
    } finally {
      migrator?.child.kill();
      await holder.end();
      await probe.end();
      writeFileSync(join(stack.runDir, `${db}.log`), migrator?.output() ?? "");
    }
  },
);
