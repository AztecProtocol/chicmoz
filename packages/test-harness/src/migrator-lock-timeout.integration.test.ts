import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { expect, inject, it } from "vitest";
import { appliedMigrations, createDatabase } from "./postgres.js";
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
          when: 1_700_000_000_000,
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

  /** Resolves with the time `pattern` first matched the output; rejects if the child exits first or `ms` pass. */
  const matched = (pattern: RegExp, ms: number) =>
    new Promise<number>((resolve, reject) => {
      const check = () => {
        if (pattern.test(output)) {
          stop();
          resolve(performance.now());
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

it("bounds a lock wait at 10 s that PGOPTIONS cannot lift, applies nothing, and applies the migration on a retry once the lock is free", async () => {
  if (!existsSync(MIGRATOR)) {
    throw new Error(
      `${relative(REPO_ROOT, MIGRATOR)} is missing; run yarn build:packages first`,
    );
  }
  const db = "migrator_lock_timeout";
  await createDatabase(stack, db);
  const cwd = join(stack.runDir, db);
  writeMigrations(cwd);

  const probe = new pg.Pool({ ...credentials(db), max: 1 });
  const holder = new pg.Client(credentials(db));
  await holder.connect();
  let migrator: ReturnType<typeof startMigrator> | undefined;
  try {
    await holder.query(`CREATE TABLE "contended" ("id" integer)`);
    // An open read holds ACCESS SHARE on the table until it commits.
    await holder.query("BEGIN");
    await holder.query(`SELECT * FROM "contended"`);

    migrator = startMigrator(cwd, {
      PATH: process.env.PATH ?? "",
      POSTGRES_IP: stack.env.POSTGRES_IP,
      POSTGRES_PORT: stack.env.POSTGRES_PORT,
      POSTGRES_ADMIN: stack.env.POSTGRES_ADMIN,
      POSTGRES_PASSWORD: stack.env.POSTGRES_PASSWORD,
      POSTGRES_DB_NAME: db,
      PGOPTIONS: "-c lock_timeout=0",
    });
    const [, altering, timedOut] = await Promise.all([
      migrator.matched(/Attempt 1: lock_timeout 10s\n/, 30_000),
      migrator.matched(/QUERY:\s+ALTER TABLE "contended"/, 30_000),
      migrator.matched(/Attempt 1: a lock wait passed lock_timeout/, 30_000),
    ]);
    expect(timedOut - altering).toBeGreaterThanOrEqual(9_000);
    expect(timedOut - altering).toBeLessThan(15_000);

    expect(await appliedMigrations(stack, db)).toEqual([]);
    const before = await probe.query(
      `SELECT to_regclass('public.applied_first') AS t`,
    );
    expect(before.rows).toEqual([{ t: null }]);

    await holder.query("COMMIT");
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
});
