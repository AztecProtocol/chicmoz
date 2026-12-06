import { splitStatements } from "@chicmoz-pkg/postgres-helper/migration-files";
import { describe, expect, it } from "vitest";
import {
  BREAKPOINT,
  MIGRATING_SERVICES,
  OUT_OF_ORDER_ENTRIES,
  appliedMigrationChanges,
  createsTableAsWith,
  downFileViolations,
  journalViolations,
  listSqlFiles,
  readDownFileViolations,
  readJournal,
  resolveMigrationsBase,
  transactionControl,
  writesRows,
  writesSharingAChunk,
} from "./migrations.js";

describe("migration journal", () => {
  it.each(MIGRATING_SERVICES)("%s runs every migration, in order", (svc) => {
    expect(
      journalViolations(
        svc,
        readJournal(svc),
        listSqlFiles(svc),
        OUT_OF_ORDER_ENTRIES[svc],
      ),
    ).toEqual([]);
  });

  it("flags every way an entry can be skipped or lost", () => {
    const entry = (idx: number, when: number, tag: string) => ({
      idx,
      when,
      tag,
    });
    const journal = {
      entries: [
        entry(0, 30, "0000_a"),
        entry(1, 20, "0001_late"),
        entry(2, 40, "0002_listed"),
        entry(3, 50, "0003_twice"),
        entry(4, 60, "0003_twice"),
      ],
    };
    const files = [
      "0000_a.sql",
      "0001_late.sql",
      "0002_listed.sql",
      "0009_orphan.sql",
    ];

    expect(
      journalViolations("svc", journal, files, ["0002_listed", "0099_gone"]),
    ).toEqual([
      expect.stringContaining("0003_twice appears more than once"),
      expect.stringContaining("0003_twice has no 0003_twice.sql"),
      expect.stringContaining("0009_orphan.sql has no journal entry"),
      expect.stringContaining("0001_late has when 20, not above 30 (0000_a)"),
      expect.stringContaining(
        "0002_listed is listed as out of order but is not",
      ),
      expect.stringContaining("exception 0099_gone is not in the journal"),
    ]);
  });
});

describe("down files", () => {
  it("give every migration after the legacy head a checked undo path", () => {
    expect(MIGRATING_SERVICES.flatMap(readDownFileViolations)).toEqual([]);
  });

  it("flag a missing, stray, unparsable or seed-only file", () => {
    const journal = {
      entries: ["0000_old", "0001_new", "0002_newer", "0003_newest"].map(
        (tag, idx) => ({ idx, when: 10 + idx, tag }),
      ),
    };
    const files: Record<string, string> = {
      "0001_new.sql": "-- irreversible: drops every stored row\n",
      "0001_new.seed.sql": "INSERT INTO t VALUES (1);\n",
      "0002_newer.sql": "BEGIN;\nCOMMIT;\n",
      "0009_gone.sql": "-- irreversible: names no journal entry\n",
    };

    expect(
      downFileViolations(
        "svc",
        journal,
        "0000_old",
        Object.keys(files),
        (file) => files[file],
      ),
    ).toEqual([
      expect.stringContaining("0002_newer.sql: expected the statements"),
      expect.stringContaining("0009_gone.sql is not <tag>.sql"),
      expect.stringContaining(
        "0001_new.seed.sql has no reversible 0001_new.sql",
      ),
      expect.stringContaining("down/0003_newest.sql is missing"),
    ]);
  });
});

it("tells the row writes among an up's top-level statements", () => {
  expect(
    splitStatements(
      `ALTER TABLE "t" ADD COLUMN "c" integer;--> statement-breakpoint
update "t" SET "c" = 1;
UPDATE"t" SET "c" = 2;
TRUNCATE"u";
WITH "d" AS (DELETE FROM "t" RETURNING *) INSERT INTO "u" SELECT * FROM "d";
-- UPDATE in a comment
CREATE TABLE "c" ("p" integer REFERENCES "p" ON DELETE CASCADE ON UPDATE CASCADE);
DO $$ BEGIN CREATE TYPE "e" AS ENUM ('a'); EXCEPTION WHEN duplicate_object THEN null; END $$;`,
    ).filter(writesRows),
  ).toEqual([
    `update "t" SET "c" = 1`,
    `UPDATE"t" SET "c" = 2`,
    `TRUNCATE"u"`,
    `WITH "d" AS (DELETE FROM "t" RETURNING *) INSERT INTO "u" SELECT * FROM "d"`,
  ]);
});

it("tells a CREATE TABLE ... AS whose query starts with WITH", () => {
  expect(
    splitStatements(
      `CREATE TABLE "a" AS WITH "d" AS (DELETE FROM "t" RETURNING *) SELECT * FROM "d";
create temp table if not exists "b" as ( with "c" as (select 1) select * from "c" );
CREATE UNLOGGED TABLE "c" WITH (fillfactor = 70) AS WITH "d" AS (DELETE FROM "t" RETURNING *) SELECT * FROM "d";
CREATE TABLE "retired" AS ((WITH "moved" AS (DELETE FROM "gaps" WHERE "request_count" > 0 RETURNING "id") SELECT "id" FROM "moved"));
CREATE TABLE "e" AS WITH "d" AS (DELETE FROM "t" RETURNING *) SELECT * FROM "d" WITH NO DATA;
CREATE TABLE "f" AS SELECT * FROM "t";
CREATE TABLE "g" ("h" integer GENERATED ALWAYS AS ("i" + 1) STORED);
CREATE VIEW "v" AS WITH "c" AS (SELECT 1) SELECT * FROM "c";`,
    ).filter(createsTableAsWith),
  ).toEqual([
    `CREATE TABLE "a" AS WITH "d" AS (DELETE FROM "t" RETURNING *) SELECT * FROM "d"`,
    `create temp table if not exists "b" as ( with "c" as (select 1) select * from "c" )`,
    `CREATE UNLOGGED TABLE "c" WITH (fillfactor = 70) AS WITH "d" AS (DELETE FROM "t" RETURNING *) SELECT * FROM "d"`,
    `CREATE TABLE "retired" AS ((WITH "moved" AS (DELETE FROM "gaps" WHERE "request_count" > 0 RETURNING "id") SELECT "id" FROM "moved"))`,
  ]);
});

it("finds the row writes that share a breakpoint chunk", () => {
  expect(
    writesSharingAChunk(`ALTER TABLE "t" ADD COLUMN "c" integer;
UPDATE "t" SET "c" = 1;
${BREAKPOINT}
-- alone
DELETE FROM "t" WHERE "c" = 2;`),
  ).toEqual([`UPDATE "t" SET "c" = 1`]);
});

it("finds the statements that would end or open a transaction", () => {
  expect(
    transactionControl(`ALTER TABLE "t" ADD COLUMN "c" integer;
${BREAKPOINT}
COMMIT;
start transaction;
DO $$ BEGIN UPDATE "t" SET "c" = 1; END $$;
CREATE FUNCTION "g"() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END;`),
  ).toEqual(["COMMIT", "start transaction", "END"]);
});

describe("applied migrations", () => {
  it("are unchanged since the base commit", ({ skip }) => {
    const base = resolveMigrationsBase();
    if (!base.ok) {
      skip(`${base.reason}; set MIGRATIONS_BASE_REF to run this check`);
      return;
    }
    expect(
      MIGRATING_SERVICES.flatMap((svc) =>
        appliedMigrationChanges(base.sha, svc),
      ),
    ).toEqual([]);
  });
});
