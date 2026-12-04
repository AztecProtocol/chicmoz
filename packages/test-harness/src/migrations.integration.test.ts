import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, inject, it } from "vitest";
import {
  MIGRATING_SERVICES,
  type MigratingService,
  downFile,
  listDownTags,
  migrationsDir,
  readDownFile,
  readJournal,
  resolveMigrationsBase,
  writeMigrationsUpTo,
} from "./migrations.js";
import {
  appliedMigrations,
  assertDeclaredSchemaExists,
  createDatabase,
  dumpSchema,
  migrateDir,
  recordMigration,
  runMigrateEntrypoint,
  runSqlFile,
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

describe.concurrent.each(MIGRATING_SERVICES)("%s migrations", (svc) => {
  it("build the declared schema from empty through the deploy entrypoint, and re-run as a no-op", async () => {
    const db = dbName("empty", svc);
    await createDatabase(stack, db);
    await runMigrateEntrypoint(stack, svc, db);
    await assertDeclaredSchemaExists(stack, await loadSchema(svc), db, svc);

    const before = await dumpSchema(stack, db);
    await migrateDir(stack, db, migrationsDir(svc), svc);
    expect(await dumpSchema(stack, db)).toBe(before);
  });

  it("upgrade from the base commit to the same schema as a fresh database", async ({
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

  // Applied again after its down file, the migration rebuilds its schema
  // only if the down file also deleted its journal row.
  it("reverse each migration that has a down file to the schema below it, then apply it again", async ({
    skip,
  }) => {
    const targets = downTargets();
    if (targets.length === 0) {
      skip(`${svc} has no down files`);
      return;
    }
    const parent = upToFolder("reverse");
    for (const { tag, at } of targets) {
      const below = dbName(`below_${at}`, svc);
      const reversed = dbName(`reversed_${at}`, svc);
      await Promise.all([
        createDatabase(stack, below),
        createDatabase(stack, reversed),
      ]);
      const upToTag = writeMigrationsUpTo(svc, at + 1, parent);
      await migrateDir(
        stack,
        below,
        writeMigrationsUpTo(svc, at, parent),
        `${svc} below ${tag}`,
      );
      await migrateDir(stack, reversed, upToTag, `${svc} up to ${tag}`);
      const applied = await dumpSchema(stack, reversed);

      const belowSchema = await dumpSchema(stack, below);
      const belowJournal = await appliedMigrations(stack, below);
      // A second run, by hand after an uncertain first, must refuse rather than reverse twice.
      for (const run of ["first", "second"]) {
        const ran = runSqlFile(stack, reversed, downFile(svc, tag));
        await (run === "first"
          ? ran
          : expect(ran).rejects.toThrow(/this migration is not applied/));
        expect(await dumpSchema(stack, reversed), `${run} run`).toBe(
          belowSchema,
        );
        // A schema dump shows no journal row, and an older row deleted too
        // would not stop the migration from applying again.
        expect(await appliedMigrations(stack, reversed), `${run} run`).toEqual(
          belowJournal,
        );
      }
      await migrateDir(stack, reversed, upToTag, `${svc} up to ${tag} again`);
      expect(await dumpSchema(stack, reversed)).toBe(applied);
    }
  });

  // Run past a newer migration, a down file that deleted its row would make
  // the next start skip its migration under the newer one's row.
  it("refuse each down file while a newer migration is applied, changing nothing", async ({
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
