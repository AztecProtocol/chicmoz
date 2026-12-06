import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  parseJournal,
  reversibleDownFile,
} from "@chicmoz-pkg/postgres-helper/migration-files";
import { type ExpectStatic, describe, inject, it } from "vitest";
import {
  BREAKPOINT,
  LEGACY_HEAD,
  MIGRATING_SERVICES,
  type MigratingService,
  downFile,
  entriesAfter,
  listDownTags,
  migrationsDir,
  readDownFile,
  readJournal,
  resolveMigrationsBase,
  seedFile,
  transactionControl,
  writeMigrationsUpTo,
  writesSharingAChunk,
} from "./migrations.js";
import {
  type Observed,
  appliedMigrations,
  assertDeclaredSchemaExists,
  createDatabase,
  dumpData,
  dumpSchema,
  dumpTables,
  migrateDir,
  migrateObserved,
  recordMigration,
  runMigrateEntrypoint,
  runSqlFile,
  tableOids,
} from "./postgres.js";
import { REPO_ROOT } from "./repo.js";
import { attach } from "./stack.js";

/** The built schema, as each service's drizzle.config selects it (a directory means every module in it). */
const SCHEMA_PATHS: Record<MigratingService, string> = {
  "explorer-api": "build/src/svcs/database/schema",
  "aztec-listener": "build/src/svcs/database/schema.js",
  "ethereum-listener": "build/src/svcs/database/schema.js",
};

const loadSchema = (svc: MigratingService) => {
  const path = join(REPO_ROOT, "services", svc, SCHEMA_PATHS[svc]);
  const files = path.endsWith(".js")
    ? [path]
    : readdirSync(path, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".js"))
        .map((file) => join(path, file));
  return Promise.all(
    files.map(
      async (file) =>
        (await import(pathToFileURL(file).href)) as Record<string, unknown>,
    ),
  );
};

const stack = attach(inject("harnessStack"));
const dbName = (prefix: string, svc: MigratingService) =>
  `${prefix}_${svc.replaceAll("-", "_")}`;

type JournalRow = { hash: string; created_at: string };

const byTime = (a: JournalRow, b: JournalRow) =>
  Number(BigInt(a.created_at) - BigInt(b.created_at)) ||
  a.hash.localeCompare(b.hash);

const tablesThatDiffer = (
  a: Record<string, string[]>,
  b: Record<string, string[]>,
) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (table) => !isDeepStrictEqual(a[table] ?? [], b[table] ?? []),
  );

/** Tables in which `after` lacks a row of `before`, duplicates counted. */
const tablesMissingRows = (
  before: Record<string, string[]>,
  after: Record<string, string[]>,
) =>
  Object.keys(before).filter((table) => {
    const left = new Map<string, number>();
    for (const row of after[table] ?? []) {
      left.set(row, (left.get(row) ?? 0) + 1);
    }
    return before[table].some((row) => {
      const n = left.get(row) ?? 0;
      left.set(row, n - 1);
      return n < 1;
    });
  });

type DownProof = {
  label: string;
  database: string;
  /** Migrations folders up to the level below the target, and up to the target. */
  below: string;
  target: string;
  /** The target's migration file and journal time. */
  up: string;
  when: number;
  down: string;
  seed: string | undefined;
  /** Whether the seed must give the round trip rows that the up changes. */
  floor: boolean;
};

/**
 * Up, down, down again and up again on one database seeded at the level
 * below. The down must restore the schema, the journal and every row, and
 * refuse its second run; the floor makes sure the up had seeded rows to change.
 * `expect` is the test's own: concurrent tests must not share one.
 */
const proveDown = async (p: DownProof, expect: ExpectStatic) => {
  const { label, database: db } = p;
  await createDatabase(stack, db);
  await migrateDir(stack, db, p.below, `${label} below`);
  const belowSchema = await dumpSchema(stack, db);
  const belowJournal = await appliedMigrations(stack, db);
  let seeded = await dumpData(stack, db);
  if (p.seed !== undefined) {
    const below = seeded;
    await runSqlFile(stack, db, p.seed);
    seeded = await dumpData(stack, db);
    const message = `${label}: a seed may only add rows`;
    expect(await dumpSchema(stack, db), message).toBe(belowSchema);
    expect(await appliedMigrations(stack, db), message).toEqual(belowJournal);
    expect(tablesMissingRows(below, seeded), message).toEqual([]);
  }
  // After the seed: a seed that rewrites a table would look like the up did.
  const seededTables = await dumpTables(stack, db);

  const upText = readFileSync(p.up, "utf8");
  let observed: Observed = { idle: [], written: [] };
  // By OID: a write reaches a seeded table under whatever name it has then.
  let seededByOid = new Map<string, string>();
  if (p.floor) {
    expect(
      transactionControl(upText),
      `${label}: these statements would end Drizzle's transaction or open another`,
    ).toEqual([]);
    expect(
      writesSharingAChunk(upText),
      `${label}: these row writes share a breakpoint chunk with other statements; put a "${BREAKPOINT}" line before and after each`,
    ).toEqual([]);
    // The up's chunks are known by their text, so no other migration may run beside them.
    const last = Math.max(...belowJournal.map((row) => Number(row.created_at)));
    expect(
      parseJournal(
        readFileSync(join(p.target, "meta", "_journal.json"), "utf8"),
      )
        .entries.filter(({ when }) => when > last)
        .map(({ when }) => when),
      `${label}: the migration under proof must be the only one pending`,
    ).toEqual([p.when]);
    seededByOid = new Map(
      Object.entries(await tableOids(stack, db)).map(([name, oid]) => [
        oid,
        name,
      ]),
    );
    observed = await migrateObserved(stack, db, p.target, label, upText);
  } else {
    await migrateDir(stack, db, p.target, label);
  }
  const upJournal = await appliedMigrations(stack, db);
  // Proves the up ran: a skipped data-only up would leave the schema as it was.
  expect(upJournal, `${label}: journal after the up`).toEqual(
    [
      ...belowJournal,
      {
        hash: createHash("sha256").update(upText).digest("hex"),
        created_at: String(p.when),
      },
    ].sort(byTime),
  );
  const applied = await dumpSchema(stack, db);

  if (p.floor) {
    const tables = await dumpTables(stack, db);
    expect(
      Object.keys(seededTables).filter(
        (table) =>
          tables[table] !== seededTables[table] && seeded[table].length === 0,
      ),
      `${label}: the up changes or removes the catalog entries of these tables (docs/migrations.md lists their parts); seed a row in each`,
    ).toEqual([]);
    // Listed in the message too: a long statement prints as "Array(1)".
    expect(
      observed.idle,
      `${label}: these statements of the up change no row on the seeded database, or no row of a table they write; seed rows they change: ${observed.idle.join(" | ")}`,
    ).toEqual([]);
    // A table the up created has no OID from the seed.
    const written = observed.written.flatMap(
      (oid) => seededByOid.get(oid) ?? [],
    );
    // The tables that differ after the up add writes no chunk shows: DO
    // blocks, functions, triggers.
    const changed = tablesThatDiffer(seeded, await dumpData(stack, db));
    // Else a down that deletes every row of such a table looks exact. A table
    // with no entry, a partitioned one with no leaf partition, holds no row on
    // any database at this level.
    expect(
      [...new Set([...written, ...changed])].filter(
        (table) =>
          Object.hasOwn(seededTables, table) && seeded[table].length === 0,
      ),
      `${label}: the up writes rows of these tables, which the seed left empty; seed a row in each`,
    ).toEqual([]);
    if (applied === belowSchema) {
      expect(
        changed,
        `${label}: the up changes no schema and no seeded row; seed rows that it changes`,
      ).not.toEqual([]);
    }
  }

  for (const run of ["first", "second"]) {
    const ran = runSqlFile(stack, db, p.down);
    // A second run, by hand after an uncertain first, must refuse rather than reverse twice.
    await (run === "first"
      ? ran
      : expect(ran, `${label}: second run`).rejects.toThrow(
          /this migration is not applied/,
        ));
    expect(
      await dumpSchema(stack, db),
      `${label}: schema after the ${run} run`,
    ).toBe(belowSchema);
    // A schema dump shows no journal row, and an older row deleted too
    // would not stop the migration from applying again.
    expect(
      await appliedMigrations(stack, db),
      `${label}: journal after the ${run} run`,
    ).toEqual(belowJournal);
    const restored = await dumpData(stack, db);
    expect(
      restored,
      `${label}: rows after the ${run} run differ in ${tablesThatDiffer(seeded, restored).join(", ")}`,
    ).toEqual(seeded);
  }

  await migrateDir(stack, db, p.target, `${label} again`);
  expect(
    await appliedMigrations(stack, db),
    `${label}: journal after the second up`,
  ).toEqual(upJournal);
  expect(
    await dumpSchema(stack, db),
    `${label}: schema after the second up`,
  ).toBe(applied);
};

describe.concurrent.each(MIGRATING_SERVICES)("%s migrations", (svc) => {
  it("build the declared schema from empty through the deploy entrypoint, and re-run as a no-op", async ({
    expect,
  }) => {
    const db = dbName("empty", svc);
    await createDatabase(stack, db);
    await runMigrateEntrypoint(stack, svc, db);
    await assertDeclaredSchemaExists(stack, await loadSchema(svc), db, svc);

    const before = await dumpSchema(stack, db);
    await migrateDir(stack, db, migrationsDir(svc), svc);
    expect(await dumpSchema(stack, db)).toBe(before);
  });

  it("upgrade from the base commit to the same schema as a fresh database", async ({
    expect,
    skip,
  }) => {
    const base = resolveMigrationsBase();
    if (!base.ok) {
      skip(`${base.reason}; set MIGRATIONS_BASE_REF to run this check`);
      return;
    }
    const baseRoot = join(stack.runDir, "base", svc);
    mkdirSync(baseRoot, { recursive: true });
    const archive = join(baseRoot, "migrations.tar");
    const folder = `services/${svc}/migrations`;
    execFileSync("git", ["archive", `--output=${archive}`, base.sha, folder], {
      cwd: REPO_ROOT,
    });
    execFileSync("tar", ["-xf", archive, "-C", baseRoot]);

    const upgraded = dbName("upgraded", svc);
    const fresh = dbName("fresh", svc);
    await Promise.all([
      createDatabase(stack, upgraded),
      createDatabase(stack, fresh),
    ]);
    await migrateDir(stack, upgraded, join(baseRoot, folder), `${svc} at base`);
    await migrateDir(stack, upgraded, migrationsDir(svc), svc);
    await migrateDir(stack, fresh, migrationsDir(svc), svc);
    expect(await dumpSchema(stack, upgraded)).toBe(
      await dumpSchema(stack, fresh),
    );
  });

  // Irreversible files hold no statement to run.
  const downTargets = () => {
    const { entries } = readJournal(svc);
    return listDownTags(svc).flatMap((tag) => {
      const at = entries.findIndex((entry) => entry.tag === tag);
      if (at === -1) {
        throw new Error(`${svc}: down/${tag}.sql names no journal entry`);
      }
      return readDownFile(svc, entries[at]).kind === "reversible"
        ? [{ tag, at, entries }]
        : [];
    });
  };
  // One folder per test: the tests run concurrently and write the same names.
  const upToFolder = (test: string) => join(stack.runDir, "up-to", test);

  it("reverse each migration that has a down file to the schema, journal and rows below it, then apply it again", async ({
    expect,
    skip,
  }) => {
    const targets = downTargets();
    if (targets.length === 0) {
      skip(`${svc} has no down files`);
      return;
    }
    const parent = upToFolder("reverse");
    const needingDown = new Set(
      entriesAfter(readJournal(svc), LEGACY_HEAD[svc]).map(({ tag }) => tag),
    );
    for (const { tag, at, entries } of targets) {
      const seed = seedFile(svc, tag);
      await proveDown(
        {
          label: `${svc} ${tag}`,
          database: dbName(`reversed_${at}`, svc),
          below: writeMigrationsUpTo(svc, at, parent),
          target: writeMigrationsUpTo(svc, at + 1, parent),
          up: join(migrationsDir(svc), `${tag}.sql`),
          when: entries[at].when,
          down: downFile(svc, tag),
          seed: existsSync(seed) ? seed : undefined,
          floor: needingDown.has(tag),
        },
        expect,
      );
    }
  });

  // Run past a newer migration, a down file that deleted its row would make
  // the next start skip its migration under the newer one's row.
  it("refuse each down file while a newer migration is applied, changing nothing", async ({
    expect,
    skip,
  }) => {
    const targets = downTargets();
    if (targets.length === 0) {
      skip(`${svc} has no down files`);
      return;
    }
    const parent = upToFolder("refuse");
    for (const { tag, at, entries } of targets) {
      const newer = dbName(`newer_${at}`, svc);
      await createDatabase(stack, newer);
      // Journal order is not time order: a later entry can have an earlier `when`.
      const { when } = entries[at];
      const next = entries.findIndex((entry, i) => i > at && entry.when > when);
      await migrateDir(
        stack,
        newer,
        writeMigrationsUpTo(svc, next === -1 ? at + 1 : next + 1, parent),
        `${svc} past ${tag}`,
      );
      if (next === -1) {
        await recordMigration(stack, newer, {
          hash: "a later migration",
          createdAt: when + 1,
        });
      }
      const schema = await dumpSchema(stack, newer);
      const journal = await appliedMigrations(stack, newer);

      await expect(
        runSqlFile(stack, newer, downFile(svc, tag)),
      ).rejects.toThrow(/newer migration/);
      expect(await dumpSchema(stack, newer)).toBe(schema);
      expect(await appliedMigrations(stack, newer)).toEqual(journal);
    }
  });
});

const SYNTHETIC_WHEN = 1_700_000_000_001;

/**
 * Two migrations folders under the run dir: `below` creates table "gap",
 * then runs `belowSql`; `target` adds `0001_change`, which runs `up`.
 */
const writeSyntheticChain = (name: string, up: string, belowSql = "") => {
  const root = join(stack.runDir, "synthetic", name);
  const files: Record<string, string> = {
    "0000_gap": `CREATE TABLE "gap" ("id" integer PRIMARY KEY, "n" integer NOT NULL DEFAULT 0);${belowSql}`,
    "0001_change": up,
  };
  const write = (folder: string, tags: string[]) => {
    mkdirSync(join(root, folder, "meta"), { recursive: true });
    writeFileSync(
      join(root, folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: tags.map((tag, idx) => ({
          idx,
          version: "7",
          when: SYNTHETIC_WHEN - 1 + idx,
          tag,
          breakpoints: true,
        })),
      }),
    );
    for (const tag of tags) {
      writeFileSync(join(root, folder, `${tag}.sql`), files[tag]);
    }
    return join(root, folder);
  };
  return {
    root,
    below: write("below", ["0000_gap"]),
    target: write("target", ["0000_gap", "0001_change"]),
  };
};

const RESET = `UPDATE "gap" SET "n" = 0;`;
const ADD_COLUMN = `ALTER TABLE "gap" ADD COLUMN "m" integer;`;
const BACKFILL = `${ADD_COLUMN}\n${BREAKPOINT}\nUPDATE "gap" SET "m" = "n" WHERE "n" < 0;`;
const DROP_COLUMN = `ALTER TABLE "gap" DROP COLUMN IF EXISTS "m";`;

type SyntheticCase = {
  name: string;
  belowSql?: string;
  up: string;
  reverse: string;
  seed?: string;
  error?: RegExp;
};

const SYNTHETIC_CASES: SyntheticCase[] = [
  {
    name: "refuses a down that leaves the rows the up changed",
    up: RESET,
    reverse: "",
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
    error: /rows after the first run differ in gap/,
  },
  {
    name: "refuses a seed whose rows a DO block leaves as they were",
    up: `DO $$ BEGIN ${RESET} END $$;`,
    reverse: "",
    seed: `INSERT INTO "gap" VALUES (1, 0);`,
    error: /the up changes no schema and no seeded row/,
  },
  {
    name: "refuses an up that changes the columns of a table the seed left empty",
    up: ADD_COLUMN,
    reverse: DROP_COLUMN,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // The added column changes every row's text, and the update still writes
    // a row version: only the rows compared around the update show it.
    name: "refuses an update that changes no seeded value beside a column it adds",
    up: `${ADD_COLUMN}\n${BREAKPOINT}\n${RESET}`,
    reverse: DROP_COLUMN,
    seed: `INSERT INTO "gap" VALUES (1, 0);`,
    error: /these statements of the up change no row on the seeded database/,
  },
  {
    name: "refuses a seed that deletes rows of the level below",
    belowSql: `INSERT INTO "gap" VALUES (1, 7);`,
    up: RESET,
    reverse: "",
    seed: `DELETE FROM "gap";`,
    error: /a seed may only add rows/,
  },
  {
    name: "accepts a down that restores every seeded row",
    up: BACKFILL,
    reverse: DROP_COLUMN,
    seed: `INSERT INTO "gap" VALUES (1, -7);`,
  },
  {
    // The reads must see temporary tables and leave the session's settings
    // alone; temporary tables named pg_class and text shadow unqualified
    // catalog names.
    name: "accepts an up that stages rows in a temporary table under the session's settings",
    up: `CREATE TEMP TABLE "pg_class" ("id" integer) ON COMMIT DROP;
CREATE TEMP TABLE "text" ("id" integer) ON COMMIT DROP;
${BREAKPOINT}
INSERT INTO "pg_class" SELECT "id" FROM "gap" WHERE current_setting('DateStyle') <> 'ISO, YMD';
${BREAKPOINT}
UPDATE "gap" SET "n" = 0 FROM "pg_class" WHERE "gap"."id" = "pg_class"."id";`,
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
  },
  {
    // Observing runs each chunk once, so the insert takes key 1.
    name: "accepts a down that deletes the row the up inserted by its generated key",
    belowSql: `CREATE TABLE "serial" ("id" serial PRIMARY KEY);`,
    up: `INSERT INTO "serial" DEFAULT VALUES;`,
    reverse: `DELETE FROM "serial" WHERE "id" = 1;`,
    seed: `INSERT INTO "serial" VALUES (100);`,
  },
  {
    // Rows are read only between chunks: neither write could be checked alone.
    name: "refuses a row write that shares its breakpoint chunk",
    belowSql: `CREATE TABLE "queue" ("id" integer PRIMARY KEY, "expires_at" timestamptz);`,
    up: `UPDATE "queue" SET "expires_at" = statement_timestamp() WHERE "expires_at" IS NULL;
DELETE FROM "queue" WHERE "expires_at" < statement_timestamp();`,
    reverse: `UPDATE "queue" SET "expires_at" = NULL WHERE "id" = 1;`,
    seed: `INSERT INTO "queue" VALUES (1, NULL);`,
    error: /share a breakpoint chunk/,
  },
  {
    // Else a down that deletes every row of it looks exact.
    name: "refuses an up that inserts into a table the seed left empty",
    up: `INSERT INTO "gap" VALUES (5, 5);`,
    reverse: `DELETE FROM "gap";`,
    error: /which the seed left empty/,
  },
  {
    // The second update reads where TimeZone came from, which reading rows must not change.
    name: "accepts writes that depend on the session's own settings and their sources",
    up: `SET LOCAL "DateStyle" = 'SQL, DMY';
${BREAKPOINT}
UPDATE "gap" SET "n" = 1 WHERE current_setting('DateStyle') = 'SQL, DMY';
${BREAKPOINT}
UPDATE "gap" SET "n" = 2 WHERE (SELECT "source" FROM pg_settings WHERE "name" = 'TimeZone') <> 'session';`,
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
  },
  {
    // The delete reaches no row in the database it runs in; a run anywhere
    // else would credit it.
    name: "refuses a delete that keeps the rows of the database it runs in",
    belowSql: `CREATE TABLE "obs" ("source_db" text);`,
    up: `ALTER TABLE "obs" ADD COLUMN "m" integer;
${BREAKPOINT}
DELETE FROM "obs" WHERE "source_db" <> current_database();`,
    reverse: `ALTER TABLE "obs" DROP COLUMN IF EXISTS "m";`,
    seed: `INSERT INTO "obs" VALUES (current_database());`,
    error: /these statements of the up change no row on the seeded database/,
  },
  {
    // The write lands under another name; the table's OID ties it to the seed.
    name: "refuses an up that writes a table the seed left empty under another name",
    belowSql: `CREATE TABLE "jobs" ("id" integer);`,
    up: `ALTER TABLE "jobs" RENAME TO "jobs_stage";
${BREAKPOINT}
INSERT INTO "jobs_stage" VALUES (1);
${BREAKPOINT}
ALTER TABLE "jobs_stage" RENAME TO "jobs";`,
    reverse: `DELETE FROM "jobs";`,
    error: /which the seed left empty/,
  },
  {
    name: "refuses a DO block that inserts into a table the seed left empty",
    up: `DO $$ BEGIN INSERT INTO "gap" VALUES (5, 5); END $$;`,
    reverse: `DELETE FROM "gap";`,
    error: /which the seed left empty/,
  },
  {
    name: "accepts two identical write chunks, observing each",
    up: [
      `UPDATE "gap" SET "n" = "n" + 1;`,
      `UPDATE "gap" SET "n" = "n" + 1;`,
    ].join(BREAKPOINT),
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
  },
  {
    name: "refuses an up that commits the transaction it runs in",
    up: `${ADD_COLUMN}\n${BREAKPOINT}\nCOMMIT;`,
    reverse: DROP_COLUMN,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
    error: /these statements would end Drizzle's transaction or open another/,
  },
  {
    // The update may run where the reads around it may not.
    name: "refuses a write whose surroundings the reads cannot see",
    belowSql: `CREATE TABLE "secret" ("id" integer);
DO $$ BEGIN CREATE ROLE "cannot_read_secret"; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, UPDATE ON "gap" TO "cannot_read_secret";`,
    up: `SET LOCAL ROLE "cannot_read_secret";
${BREAKPOINT}
UPDATE "gap" SET "n" = 0;
${BREAKPOINT}
RESET ROLE;`,
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
    error:
      /the row read before chunk 2 \(UPDATE "gap" SET "n" = 0\) failed: reading table secret: permission denied/,
  },
  {
    // Renamed back and emptied again, the table ends as the seed left it:
    // only its OID ties the writes to it.
    name: "refuses an up that writes and empties a table the seed left empty under another name",
    belowSql: `CREATE TABLE "jobs" ("id" integer);`,
    up: `${ADD_COLUMN}
${BREAKPOINT}
ALTER TABLE "jobs" RENAME TO "jobs_stage";
${BREAKPOINT}
INSERT INTO "jobs_stage" VALUES (1);
${BREAKPOINT}
DELETE FROM "jobs_stage" WHERE "id" = 1;
${BREAKPOINT}
ALTER TABLE "jobs_stage" RENAME TO "jobs";`,
    reverse: `${DROP_COLUMN}\nDELETE FROM "jobs";`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
    error: /which the seed left empty/,
  },
  {
    // The second chunk is observed too, and finds no row left to change.
    name: "refuses the second of two identical write chunks when it changes no row",
    up: [
      `UPDATE "gap" SET "n" = 8 WHERE "n" = 7;`,
      `UPDATE "gap" SET "n" = 8 WHERE "n" = 7;`,
    ].join(BREAKPOINT),
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
    error: /these statements of the up change no row on the seeded database/,
  },
  {
    // Under the role, row security hides every row of "audit" from the reads.
    name: "refuses a write whose rows row security hides from the reads",
    belowSql: `CREATE TABLE "audit" ("id" integer);
ALTER TABLE "audit" ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN CREATE ROLE "writes_audit"; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT ON "audit" TO "writes_audit";
GRANT SELECT ON "gap" TO "writes_audit";
CREATE POLICY "audit_insert" ON "audit" FOR INSERT TO "writes_audit" WITH CHECK (true);`,
    up: `SET LOCAL ROLE "writes_audit";
${BREAKPOINT}
INSERT INTO "audit" VALUES (2);
${BREAKPOINT}
RESET ROLE;`,
    reverse: `DELETE FROM "audit" WHERE "id" = 2;`,
    seed: `INSERT INTO "audit" VALUES (1);`,
    error:
      /the row read before chunk 2 \(INSERT INTO "audit" VALUES \(2\)\) failed: reading table audit: query would be affected by row-level security policy/,
  },
  {
    // The rows stay in the archive, which the down drops. A table with no
    // columns still holds rows.
    name: "refuses an up that replaces a table the seed left empty",
    belowSql: `CREATE TABLE "events" ();`,
    up: `ALTER TABLE "events" RENAME TO "events_archive";
${BREAKPOINT}
CREATE TABLE "events" ();`,
    reverse: `DROP TABLE "events_archive";`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // A partitioned table has no file node: only its OID shows the replacement.
    name: "refuses an up that replaces a partitioned table the seed left empty",
    belowSql: `CREATE TABLE "events" ("id" bigint) PARTITION BY RANGE ("id");
CREATE TABLE "events_all" PARTITION OF "events" DEFAULT;`,
    up: `ALTER TABLE "events" RENAME TO "events_archive";
${BREAKPOINT}
CREATE TABLE "events" ("id" bigint) PARTITION BY RANGE ("id");`,
    reverse: `DROP TABLE "events_archive";
CREATE TABLE "events_all" PARTITION OF "events" DEFAULT;`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // Added again, the column has a new number and none of its old values.
    name: "refuses an up that drops and adds a column of a table the seed left empty",
    up: `ALTER TABLE "gap" DROP COLUMN "n";
${BREAKPOINT}
ALTER TABLE "gap" ADD COLUMN "n" integer NOT NULL DEFAULT 0;
${BREAKPOINT}
CREATE INDEX "gap_n" ON "gap" ("n");`,
    reverse: `DROP INDEX IF EXISTS "gap_n";`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // Rewritten to the same shape, the table has a new file node and new values.
    name: "refuses an up that rewrites a table the seed left empty",
    up: `ALTER TABLE "gap" ALTER COLUMN "n" TYPE integer USING "n" * 2;
${BREAKPOINT}
CREATE INDEX "gap_n" ON "gap" ("n");`,
    reverse: `DROP INDEX IF EXISTS "gap_n";`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // The truncate gives "untouched" a new file node before the up runs.
    name: "accepts a seed that truncates a table the up does not touch",
    belowSql: `CREATE TABLE "untouched" ("id" integer);`,
    up: RESET,
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);
TRUNCATE "untouched";`,
  },
  {
    // Every stored PENDING now reads QUEUED; the rebuild turns it into FAILED.
    name: "refuses an up that renames a value of an enum a table the seed left empty uses",
    belowSql: `CREATE TYPE "status" AS ENUM ('PENDING', 'FAILED');
CREATE TABLE "jobs" ("id" integer PRIMARY KEY, "status" "status" NOT NULL);`,
    up: `ALTER TYPE "status" RENAME VALUE 'PENDING' TO 'QUEUED';`,
    reverse: `ALTER TABLE "jobs" ALTER COLUMN "status" TYPE text;
DROP TYPE "status";
CREATE TYPE "status" AS ENUM ('PENDING', 'FAILED');
ALTER TABLE "jobs" ALTER COLUMN "status" TYPE "status"
  USING CASE WHEN "status" = 'PENDING' THEN 'PENDING'::"status" ELSE 'FAILED'::"status" END;`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // Detached, the partition's rows leave "events"; the down drops them.
    // "events_new" stays, so "events" keeps a leaf and an unchanged entry:
    // only the parents and bound of "events_old" show the detach.
    name: "refuses an up that detaches a partition the seed left empty",
    belowSql: `CREATE TABLE "events" ("id" bigint) PARTITION BY RANGE ("id");
CREATE TABLE "events_old" PARTITION OF "events" FOR VALUES FROM (0) TO (100);
CREATE TABLE "events_new" PARTITION OF "events" FOR VALUES FROM (100) TO (200);`,
    up: `ALTER TABLE "events" DETACH PARTITION "events_old";`,
    reverse: `DROP TABLE "events_old";
CREATE TABLE "events_old" PARTITION OF "events" FOR VALUES FROM (0) TO (100);`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // Its only partition is partitioned too, so the tree holds no row and can
    // take none: no seed could cover it.
    name: "accepts an up that replaces a partitioned table with no leaf partition",
    belowSql: `CREATE TABLE "events" ("id" bigint, "k" integer) PARTITION BY LIST ("k");
CREATE TABLE "events_block" PARTITION OF "events" FOR VALUES IN (1) PARTITION BY RANGE ("id");`,
    up: `DROP TABLE "events";
${BREAKPOINT}
CREATE TABLE "events" ("id" bigint, "k" integer) PARTITION BY HASH ("id");`,
    reverse: `DROP TABLE "events";
CREATE TABLE "events" ("id" bigint, "k" integer) PARTITION BY LIST ("k");
CREATE TABLE "events_block" PARTITION OF "events" FOR VALUES IN (1) PARTITION BY RANGE ("id");`,
  },
  {
    name: "accepts an up that fills a partitioned table with no partition",
    belowSql: `CREATE TABLE "events" ("id" bigint) PARTITION BY RANGE ("id");`,
    up: `CREATE TABLE "events_0" PARTITION OF "events" FOR VALUES FROM (0) TO (100);
${BREAKPOINT}
INSERT INTO "events" VALUES (1);`,
    reverse: `DROP TABLE "events_0";`,
  },
  {
    // Only its parents change: the child's rows leave "events"; the down drops them.
    name: "refuses an up that takes a table the seed left empty out of its parent",
    belowSql: `CREATE TABLE "events" ("id" bigint);
CREATE TABLE "events_old" () INHERITS ("events");`,
    up: `ALTER TABLE "events_old" NO INHERIT "events";`,
    reverse: `DROP TABLE "events_old";
CREATE TABLE "events_old" () INHERITS ("events");`,
    error: /the up changes or removes the catalog entries of these tables/,
  },
  {
    // The CTE runs in full though nothing reads it; the down restores only l2.
    name: "refuses a statement that writes a table the seed left empty beside a seeded one",
    belowSql: `CREATE TABLE "l1_open_gap" ("id" integer PRIMARY KEY, "request_count" integer NOT NULL DEFAULT 0);
CREATE TABLE "l2_open_gap" ("id" integer PRIMARY KEY, "request_count" integer NOT NULL DEFAULT 0);`,
    seed: `INSERT INTO "l2_open_gap" VALUES (1, 7);`,
    up: `CREATE TABLE "gap_backup" AS SELECT "id", "request_count" FROM "l2_open_gap";
${BREAKPOINT}
WITH "l1" AS (UPDATE "l1_open_gap" SET "request_count" = 0 WHERE "request_count" > 0) UPDATE "l2_open_gap" SET "request_count" = 0 WHERE "request_count" > 0;`,
    reverse: `UPDATE "l2_open_gap" AS t SET "request_count" = b."request_count" FROM "gap_backup" AS b WHERE b."id" = t."id";
DROP TABLE "gap_backup";`,
    error: /no row of public\.l1_open_gap changed/,
  },
  {
    // PostgreSQL joins string constants split across lines; on one line they
    // are a syntax error, so the plan must see the chunk as Drizzle sends it.
    name: "accepts an update whose string literal continues on the next line",
    up: `-- a comment the splitter drops
UPDATE "gap" SET "n" = length('QUE'
'UED') WHERE "id" = 1;`,
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
  },
  {
    // The deleted rows come back from "retired" without their request counts.
    name: "refuses a CREATE TABLE AS whose WITH deletes from a table the seed left empty",
    belowSql: `CREATE TABLE "gaps" ("id" integer PRIMARY KEY, "request_count" integer NOT NULL DEFAULT 0);`,
    up: `CREATE TABLE "retired" AS WITH "moved" AS (DELETE FROM "gaps" WHERE "request_count" > 0 RETURNING "id") SELECT "id" FROM "moved";`,
    reverse: `INSERT INTO "gaps" ("id") SELECT "id" FROM "retired";
DROP TABLE "retired";`,
    error: /no row of public\.gaps changed/,
  },
  {
    // The rule's NOTIFY is a bare string in the plan, beside the update's plan.
    name: "accepts an update of a table whose rule also notifies",
    belowSql: `CREATE RULE "gap_notify" AS ON UPDATE TO "gap" DO ALSO NOTIFY "gap_changed";`,
    up: `UPDATE "gap" SET "n" = 0 WHERE "id" = 1;`,
    reverse: `UPDATE "gap" SET "n" = 7 WHERE "id" = 1;`,
    seed: `INSERT INTO "gap" VALUES (1, 7);`,
  },
];

// Concurrent: each case has its own databases and folders, named by its index.
it.concurrent.for(SYNTHETIC_CASES.map((c, index) => ({ ...c, index })))(
  "the round trip $index: $name",
  async ({ index, ...c }, { expect }) => {
    const name = `${index}_${c.name.replaceAll(/\W+/g, "_")}`.slice(0, 40);
    const chain = writeSyntheticChain(name, c.up, c.belowSql);
    const down = join(chain.root, "down.sql");
    writeFileSync(down, reversibleDownFile(SYNTHETIC_WHEN, c.reverse));
    let seed: string | undefined;
    if (c.seed !== undefined) {
      seed = join(chain.root, "seed.sql");
      writeFileSync(seed, c.seed);
    }
    const proof = proveDown(
      {
        label: name,
        database: `synthetic_${name}`.slice(0, 63).toLowerCase(),
        below: chain.below,
        target: chain.target,
        up: join(chain.target, "0001_change.sql"),
        when: SYNTHETIC_WHEN,
        down,
        seed,
        floor: true,
      },
      expect,
    );
    await (c.error === undefined
      ? proof
      : expect(proof).rejects.toThrow(c.error));
  },
);
