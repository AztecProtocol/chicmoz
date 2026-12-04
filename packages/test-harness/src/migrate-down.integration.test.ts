import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  MIGRATION_LOCK_SQL,
  MIGRATION_UNLOCK_SQL,
  reversibleDownFile,
} from "@chicmoz-pkg/postgres-helper";
import pg from "pg";
import { expect, inject, it } from "vitest";
import {
  appliedMigrations,
  createDatabase,
  dumpSchema,
  migrateDir,
  runNode,
} from "./postgres.js";
import { REPO_ROOT } from "./repo.js";
import { attach } from "./stack.js";

const stack = attach(inject("harnessStack"));
const SCRIPT = join(
  REPO_ROOT,
  "services",
  "explorer-api",
  "build",
  "scripts",
  "migrate-down.js",
);
const WHEN = 1_700_000_000_000;

/**
 * A service directory whose chain creates table "gap", then adds a column,
 * each with a down file. `variant` changes the second migration's file, as
 * another service's would; `count` keeps only the first entries in the journal.
 */
const writeService = (name: string, { variant = "", count = 2 } = {}) => {
  const dir = join(stack.runDir, "migrate-down", name);
  const migrations = join(dir, "migrations");
  mkdirSync(join(migrations, "meta"), { recursive: true });
  mkdirSync(join(migrations, "down"), { recursive: true });
  const chain = [
    {
      tag: "0000_gap",
      up: `CREATE TABLE "gap" ("id" integer PRIMARY KEY);`,
      reverse: `DROP TABLE IF EXISTS "gap";`,
    },
    {
      tag: "0001_column",
      up: `ALTER TABLE "gap" ADD COLUMN "c" integer;${variant}`,
      reverse: `ALTER TABLE "gap" DROP COLUMN IF EXISTS "c";`,
    },
  ].slice(0, count);
  writeFileSync(
    join(migrations, "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: chain.map(({ tag }, idx) => ({
        idx,
        version: "7",
        when: WHEN + idx,
        tag,
        breakpoints: true,
      })),
    }),
  );
  chain.forEach(({ tag, up, reverse }, idx) => {
    writeFileSync(join(migrations, `${tag}.sql`), up);
    writeFileSync(
      join(migrations, "down", `${tag}.sql`),
      reversibleDownFile(WHEN + idx, reverse),
    );
  });
  return { dir, migrations };
};

/** Whether a session in `database` waits for a lock while running a query LIKE `pattern`, polled for up to 10 s. */
const waitsForLock = async (
  probe: pg.Client,
  database: string,
  pattern: string,
) => {
  for (let i = 0; i < 200; i++) {
    const { rows } = await probe.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = $1 AND wait_event_type = 'Lock' AND query LIKE $2`,
      [database, pattern],
    );
    if (rows.length > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

it("undoes only the newest migration of the named database, through the built entrypoint", async () => {
  if (!existsSync(SCRIPT)) {
    throw new Error(
      `${relative(REPO_ROOT, SCRIPT)} is missing; run yarn build first`,
    );
  }
  const svc = writeService("svc");
  const other = writeService("other", { variant: "\n-- another file" });
  const below = writeService("below", { count: 1 });
  const [db, otherDb, belowDb] = [
    "down_cli",
    "down_cli_other",
    "down_cli_below",
  ];
  await Promise.all(
    [db, otherDb, belowDb].map((name) => createDatabase(stack, name)),
  );
  await migrateDir(stack, db, svc.migrations, "svc");
  await migrateDir(stack, otherDb, other.migrations, "other");
  await migrateDir(stack, belowDb, below.migrations, "below");

  const run = (
    database: string,
    args: string[],
    env: Record<string, string> = {},
  ) =>
    runNode(
      SCRIPT,
      svc.dir,
      {
        PATH: process.env.PATH ?? "",
        POSTGRES_IP: stack.env.POSTGRES_IP,
        POSTGRES_PORT: stack.env.POSTGRES_PORT,
        POSTGRES_ADMIN: stack.env.POSTGRES_ADMIN,
        POSTGRES_PASSWORD: stack.env.POSTGRES_PASSWORD,
        POSTGRES_DB_NAME: database,
        ...env,
      },
      args,
    );
  const apply = ["0001_column", "--database", db, "--apply"];
  const schema = await dumpSchema(stack, db);
  const journal = await appliedMigrations(stack, db);
  const expectUnchanged = async (output: string) => {
    expect(await dumpSchema(stack, db), output).toBe(schema);
    expect(await appliedMigrations(stack, db), output).toEqual(journal);
  };

  const preview = await run(db, ["0001_column", "--database", db]);
  expect(preview.code, preview.output).toBe(0);
  expect(preview.output).toContain(`DROP COLUMN IF EXISTS "c"`);
  expect(preview.output).toContain("Preview only: nothing changed.");
  await expectUnchanged(preview.output);

  const wrongName = await run(db, [
    "0001_column",
    "--database",
    otherDb,
    "--apply",
  ]);
  expect(wrongName.code).toBe(1);
  expect(wrongName.output).toContain(
    `Connected to database ${db}, not ${otherDb}.`,
  );
  await expectUnchanged(wrongName.output);

  const notNewest = await run(db, ["0000_gap", "--database", db, "--apply"]);
  expect(notNewest.code).toBe(1);
  expect(notNewest.output).toContain(
    "0000_gap is not the newest applied migration",
  );
  expect(notNewest.output).toContain(`created_at ${WHEN + 1}`);
  await expectUnchanged(notNewest.output);

  const otherService = await run(otherDb, [
    "0001_column",
    "--database",
    otherDb,
    "--apply",
  ]);
  expect(otherService.code).toBe(1);
  expect(otherService.output).toContain("has another hash");

  // PGOPTIONS cannot move the reverse statements off public.
  const applied = await run(db, apply, {
    PGOPTIONS: "-c search_path=pg_catalog",
  });
  expect(applied.code, applied.output).toBe(0);
  const belowSchema = await dumpSchema(stack, belowDb);
  const belowJournal = await appliedMigrations(stack, belowDb);
  expect(await dumpSchema(stack, db)).toBe(belowSchema);
  expect(await appliedMigrations(stack, db)).toEqual(belowJournal);

  // The run takes the lock before its checks: another session holding it
  // undoes the migration meanwhile, so the run then finds nothing to undo.
  await migrateDir(stack, db, svc.migrations, "svc again");
  const holder = new pg.Client({
    host: stack.env.POSTGRES_IP,
    port: Number(stack.env.POSTGRES_PORT),
    user: stack.env.POSTGRES_ADMIN,
    password: stack.env.POSTGRES_PASSWORD,
    database: db,
  });
  await holder.connect();
  let late: ReturnType<typeof run> | undefined;
  try {
    await holder.query(MIGRATION_LOCK_SQL);
    late = run(db, apply);
    // Awaited below; handled here so a test that fails first leaves no unhandled rejection.
    late.catch(() => undefined);
    expect(await waitsForLock(holder, db, "%pg_advisory_lock(%")).toBe(true);
    await holder.query(
      readFileSync(join(svc.migrations, "down", "0001_column.sql"), "utf8"),
    );
    await holder.query(MIGRATION_UNLOCK_SQL);
    const refused = await late;
    expect(refused.code, refused.output).toBe(1);
    expect(refused.output).toContain("0001_column is not applied here");
    expect(refused.output).toContain(
      `Newest applied migration: created_at ${WHEN},`,
    );
  } finally {
    // Closing the session releases the lock, so the run ends before the test does.
    await holder.end();
    await late?.catch(() => undefined);
  }
  expect(await dumpSchema(stack, db)).toBe(belowSchema);
  expect(await appliedMigrations(stack, db)).toEqual(belowJournal);
});
