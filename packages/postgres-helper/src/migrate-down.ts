/* eslint-disable no-console */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { type NodePgDatabase, drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { z } from "zod";
import { dbCredentials } from "./environment.js";
import { migratorOptions } from "./lock-timeout.js";
import { parseDownFile, parseJournal } from "./migration-files.js";
import { MIGRATION_LOCK_SQL, MIGRATION_UNLOCK_SQL } from "./migration-lock.js";

const MIGRATIONS = "./migrations";
const STATEMENT_TIMEOUT = "60s";
const USAGE = "usage: yarn migrate:down <tag> --database <name> [--apply]";

const argsSchema = z.object({
  tag: z.string().regex(/^\d{4}_[a-z0-9_]+$/),
  database: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  apply: z.boolean(),
  extra: z.array(z.string()).length(0),
});

/** A stop the operator acts on: printed alone, exit 1. */
class Refusal extends Error {}

const parseCli = (argv: readonly string[]) => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        database: { type: "string" },
        apply: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    throw new Refusal(`${(e as Error).message}\n${USAGE}`);
  }
  const [tag, ...extra] = parsed.positionals;
  const args = argsSchema.safeParse({ ...parsed.values, tag, extra });
  if (!args.success) {
    throw new Refusal(USAGE);
  }
  return args.data;
};

const readOrRefuse = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Refusal(`${path} cannot be read.`);
  }
};

type Head = { created_at: string; hash: string } | undefined;

const readHead = async (db: NodePgDatabase): Promise<Head> =>
  (
    await db.execute<{ created_at: string; hash: string }>(
      sql`SELECT created_at::text AS created_at, hash FROM "drizzle"."__drizzle_migrations" ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
  ).rows[0];

const describeHead = (head: Head) =>
  head === undefined
    ? "No migration is applied."
    : `Newest applied migration: created_at ${head.created_at}, hash ${head.hash}.`;

const hasCode = (e: unknown, code: string): boolean =>
  typeof e === "object" && e !== null && "code" in e && e.code === code;

/** Refuses unless `db` is `database` and its newest applied migration is `when`, with `hash`. */
const checkTarget = async (
  db: NodePgDatabase,
  target: { tag: string; database: string; when: number; hash: string },
): Promise<Head> => {
  const [{ name }] = (
    await db.execute<{ name: string }>(sql`SELECT current_database() AS name`)
  ).rows;
  let head: Head;
  try {
    head = await readHead(db);
  } catch (e) {
    if (hasCode(e, "42P01") || hasCode(e, "3F000")) {
      throw new Refusal(`${name} has no migration journal.`);
    }
    throw e;
  }
  const refuse = (why: string) => new Refusal(`${why} ${describeHead(head)}`);
  if (name !== target.database) {
    throw refuse(`Connected to database ${name}, not ${target.database}.`);
  }
  const [{ newer }] = (
    await db.execute<{ newer: number }>(
      sql`SELECT count(*)::int AS newer FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > ${target.when}`,
    )
  ).rows;
  if (newer > 0) {
    throw refuse(
      `${target.tag} is not the newest applied migration: undo the ${newer} newer first.`,
    );
  }
  const { rows } = await db.execute<{ hash: string }>(
    sql`SELECT hash FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = ${target.when}`,
  );
  if (rows.length !== 1) {
    throw refuse(
      `${target.tag} is not applied here: ${rows.length} journal rows have created_at ${target.when}.`,
    );
  }
  // The name catches another network's database; the hash, another service's.
  if (rows[0].hash !== target.hash) {
    throw refuse(
      `The journal row at ${target.when} has another hash: this database did not run this service's ${target.tag}.`,
    );
  }
  return head;
};

/**
 * `yarn migrate:down <tag> --database <name> [--apply]`, run from a service's
 * directory against the database its POSTGRES_* variables name. Previews the
 * down file of the newest applied migration; with `--apply`, runs it. Never
 * rejects: a refusal or a failure exits 1.
 */
export async function runMigrationDown(argv: readonly string[]): Promise<void> {
  let code = 0;
  let pool: pg.Pool | undefined;
  let stage: "checking" | "sent" | "committed" = "checking";
  try {
    const args = parseCli(argv);
    const { entries } = parseJournal(
      readOrRefuse(join(MIGRATIONS, "meta", "_journal.json")),
    );
    const entry = entries.find(({ tag }) => tag === args.tag);
    if (entry === undefined) {
      throw new Refusal(`${args.tag} is not in this service's journal.`);
    }
    const downPath = join(MIGRATIONS, "down", `${args.tag}.sql`);
    const text = readOrRefuse(downPath);
    let kind;
    try {
      kind = parseDownFile(text, entry.when);
    } catch (e) {
      throw new Refusal(`${downPath}: ${(e as Error).message}`);
    }
    if (kind.kind === "irreversible") {
      throw new Refusal(`${args.tag} is irreversible: ${kind.reason}`);
    }
    // As Drizzle hashes it when it applies the migration.
    const hash = createHash("sha256")
      .update(readOrRefuse(join(MIGRATIONS, `${args.tag}.sql`)))
      .digest("hex");

    pool = new pg.Pool({
      ...dbCredentials,
      max: 1,
      // Last, so PGOPTIONS can lift neither bound.
      options: `${migratorOptions(process.env.PGOPTIONS)} -c statement_timeout=${STATEMENT_TIMEOUT}`,
    });
    pool.on("error", (e) => {
      console.error(`🐘 Idle connection failed: ${e.message}`);
    });
    const client = await pool.connect();
    const onError = (e: Error) => {
      console.error(`🐘 Connection failed: ${e.message}`);
    };
    client.on("error", onError);
    // Unless every step succeeded, the session may hold the lock or an open transaction: close it.
    let reusable = false;
    try {
      const db = drizzle(client);
      if (args.apply) {
        // Held from the checks through the file, whose own lock this session then already holds.
        await db.execute(sql.raw(MIGRATION_LOCK_SQL));
      }
      const head = await checkTarget(db, { ...args, when: entry.when, hash });
      console.log(
        [
          `Database: ${args.database}`,
          `Migration: ${args.tag} (created_at ${entry.when})`,
          describeHead(head),
          `Down file ${downPath}:`,
          text,
        ].join("\n"),
      );
      if (args.apply) {
        stage = "sent";
        await db.execute(sql.raw(text));
        stage = "committed";
        console.log(`Undid ${args.tag}. ${describeHead(await readHead(db))}`);
        try {
          await db.execute(sql.raw(MIGRATION_UNLOCK_SQL));
          reusable = true;
        } catch (e) {
          console.log(
            `Could not release the migration lock (${String(e)}); closing the session releases it.`,
          );
        }
      } else {
        console.log("Preview only: nothing changed. Add --apply to run it.");
        reusable = true;
      }
    } finally {
      client.removeListener("error", onError);
      client.release(!reusable);
    }
  } catch (e) {
    code = 1;
    console.error(e instanceof Refusal ? `Refused. ${e.message}` : e);
    if (stage === "committed") {
      console.error("The down file had committed before this failure.");
    } else if (stage === "sent" && !(e instanceof pg.DatabaseError)) {
      // A server error rolls the file's one transaction back; a lost connection leaves it unknown.
      console.error(
        "The down file may have committed: run this again without --apply to see the head now.",
      );
    }
  }
  try {
    await pool?.end();
  } catch (e) {
    console.error(e);
    code = 1;
  }
  process.exit(code);
}
