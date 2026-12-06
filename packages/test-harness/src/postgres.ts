import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Logger, is, sql } from "drizzle-orm";
import { type NodePgDatabase, drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { IndexedColumn, PgTable, getTableConfig } from "drizzle-orm/pg-core";
import {
  parseJournal,
  splitStatements,
} from "@chicmoz-pkg/postgres-helper/migration-files";
import pg from "pg";
import { z } from "zod";
import {
  BREAKPOINT,
  type MigratingService,
  migrationsDir,
  observedWrite,
  plannable,
  writesRows,
} from "./migrations.js";
import { REPO_ROOT } from "./repo.js";
import { type StackInfo } from "./stack.js";

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;

const checkIdentifier = (name: string) => {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`database name "${name}" must match ${IDENTIFIER}`);
  }
  return name;
};

const credentials = (stack: StackInfo, database: string) => ({
  host: stack.env.POSTGRES_IP,
  port: Number(stack.env.POSTGRES_PORT),
  user: stack.env.POSTGRES_ADMIN,
  password: stack.env.POSTGRES_PASSWORD,
  database,
});

const withDb = async <T>(
  stack: StackInfo,
  database: string,
  use: (db: NodePgDatabase) => Promise<T>,
): Promise<T> => {
  const pool = new pg.Pool({ ...credentials(stack, database), max: 1 });
  try {
    return await use(drizzle(pool));
  } finally {
    await pool.end();
  }
};

/** Cloning from `template` fails while any session is connected to the template. */
export const createDatabase = (
  stack: StackInfo,
  name: string,
  { template }: { template?: string } = {},
): Promise<unknown> =>
  withDb(stack, "postgres", (db) =>
    db.execute(
      template === undefined
        ? sql`CREATE DATABASE ${sql.identifier(checkIdentifier(name))}`
        : sql`CREATE DATABASE ${sql.identifier(
            checkIdentifier(name),
          )} TEMPLATE ${sql.identifier(checkIdentifier(template))}`,
    ),
  );

/**
 * The `<tag>.sql` holding the failing statement: the latest logged query that
 * belongs to a migration file (Drizzle logs each query before running it and
 * logs the rollback after the failure), by Drizzle's own breakpoint split.
 */
const fileOfFailure = (folder: string, queries: readonly string[]) => {
  const { entries } = parseJournal(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  );
  const files = entries.map(({ tag }) => ({
    file: `${tag}.sql`,
    statements: new Set(
      readFileSync(join(folder, `${tag}.sql`), "utf8")
        .split("--> statement-breakpoint")
        .map((s) => s.trim()),
    ),
  }));
  for (const query of [...queries].reverse()) {
    const match = files.find(({ statements }) => statements.has(query.trim()));
    if (match) {
      return match.file;
    }
  }
  return "the migrator's own bookkeeping";
};

type Query = (...args: unknown[]) => unknown;

/**
 * Applies the pending migrations in `folder` with Drizzle's migrator, in
 * process. A failure names the SQL file that holds the failing statement.
 * `observe` returns the `query` Drizzle calls in place of the client's.
 */
export const migrateDir = async (
  stack: StackInfo,
  database: string,
  folder: string,
  label: string,
  observe?: (client: pg.Client) => Query,
): Promise<void> => {
  const queries: string[] = [];
  const logger: Logger = {
    logQuery: (q) => {
      queries.push(q);
    },
  };
  // A client, not a pool: given a pool, Drizzle runs its transaction on a
  // client it checks out, out of `observe`'s reach; given anything else, it
  // calls only `query`.
  const client = new pg.Client(credentials(stack, database));
  await client.connect();
  try {
    const session =
      observe === undefined
        ? client
        : ({ query: observe(client) } as unknown as pg.Client);
    await migrate(drizzle(session, { logger }), { migrationsFolder: folder });
  } catch (e) {
    throw new Error(
      `${label}: ${fileOfFailure(folder, queries)} failed: ${
        (e as Error).message
      }`,
    );
  } finally {
    await client.end();
  }
};

const withPool = async <T>(
  stack: StackInfo,
  database: string,
  use: (pool: pg.Pool) => Promise<T>,
): Promise<T> => {
  const pool = new pg.Pool({ ...credentials(stack, database), max: 1 });
  try {
    return await use(pool);
  } finally {
    await pool.end();
  }
};

/** Runs a whole SQL file, such as a hand-run down file, as one simple query. */
export const runSqlFile = async (
  stack: StackInfo,
  database: string,
  file: string,
): Promise<void> => {
  await withPool(stack, database, (pool) =>
    pool.query(readFileSync(file, "utf8")),
  );
};

export const appliedMigrations = (
  stack: StackInfo,
  database: string,
): Promise<{ hash: string; created_at: string }[]> =>
  withPool(
    stack,
    database,
    async (pool) =>
      (
        await pool.query<{ hash: string; created_at: string }>(
          `SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at, hash`,
        )
      ).rows,
  );

/** Adds a journal row as Drizzle does after applying a migration. */
export const recordMigration = async (
  stack: StackInfo,
  database: string,
  { hash, createdAt }: { hash: string; createdAt: number },
): Promise<void> => {
  await withPool(stack, database, (pool) =>
    pool.query(
      `INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)`,
      [hash, createdAt],
    ),
  );
};

export const runNode = (
  script: string,
  cwd: string,
  env: Record<string, string>,
  args: readonly string[] = [],
) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd,
      env,
      timeout: 120_000,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });

/**
 * Runs a service's built migrate entrypoint (`build/scripts/migrate.js`, the
 * deploy command) against `database`. The child gets only the Postgres
 * variables, so an inherited TOTAL_DB_RESET can never reach it. On failure the
 * migrations are replayed in process into a scratch database to name the file.
 */
export const runMigrateEntrypoint = async (
  stack: StackInfo,
  svc: MigratingService,
  database: string,
): Promise<void> => {
  const cwd = join(REPO_ROOT, "services", svc);
  const script = join(cwd, "build", "scripts", "migrate.js");
  if (!existsSync(script)) {
    throw new Error(
      `${svc}: ${relative(REPO_ROOT, script)} is missing; run yarn build first`,
    );
  }
  const { code, output } = await runNode(script, cwd, {
    PATH: process.env.PATH ?? "",
    POSTGRES_IP: stack.env.POSTGRES_IP,
    POSTGRES_PORT: stack.env.POSTGRES_PORT,
    POSTGRES_ADMIN: stack.env.POSTGRES_ADMIN,
    POSTGRES_PASSWORD: stack.env.POSTGRES_PASSWORD,
    POSTGRES_DB_NAME: checkIdentifier(database),
  });
  const log = join(stack.runDir, `migrate-${svc}-${database}.log`);
  writeFileSync(log, output);
  if (code === 0) {
    return;
  }
  const scratch = `${database}_replay`.slice(0, 63);
  await createDatabase(stack, scratch);
  const located = await migrateDir(
    stack,
    scratch,
    migrationsDir(svc),
    svc,
  ).then(
    () => "an in-process replay of the same migrations passed",
    (e: Error) => e.message,
  );
  throw new Error(
    `${svc}: migrate entrypoint exited ${code} (${relative(
      REPO_ROOT,
      log,
    )}); ${located}`,
  );
};

/** Settings that decide how values print as text, pinned so that equal rows print alike. */
const OUTPUT_SETTINGS: [string, string][] = [
  ["DateStyle", "ISO,YMD"],
  ["TimeZone", "UTC"],
  ["IntervalStyle", "postgres"],
  ["bytea_output", "hex"],
  ["extra_float_digits", "1"],
];
const TEXT_OUTPUT = OUTPUT_SETTINGS.map(
  ([name, value]) => `-c ${name}=${value}`,
).join(" ");

/**
 * `dumpData` on a connection that has the output settings, inside its
 * transaction if one is open: the tables of `public`, or with `temp`, the
 * session's temporary tables.
 */
const readData = async (
  db: NodePgDatabase,
  { temp = false } = {},
): Promise<Record<string, string[]>> => {
  // Qualified: tables and types are looked up in the temporary schema before
  // pg_catalog, so a temporary table named pg_class or text would shadow them.
  const { rows: tables } = await db.execute<{ schema: string; name: string }>(
    sql`SELECT n.nspname AS schema, c.relname AS name
          FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p')
           AND ${temp ? sql`n.oid = pg_catalog.pg_my_temp_schema()` : sql`n.nspname = 'public'`}
         ORDER BY 2`,
  );
  const data: [string, string[]][] = [];
  for (const { schema, name } of tables) {
    // ROW(t.*), not t: a column named t would stand in for the row.
    const query = sql`SELECT ROW(t.*)::pg_catalog.text COLLATE pg_catalog."C" AS row FROM ${sql.identifier(schema)}.${sql.identifier(name)} AS t ORDER BY 1`;
    const { rows } = await db
      .execute<{ row: string }>(query)
      .catch((e: Error) => {
        throw new Error(`reading table ${name}: ${e.message}`);
      });
    data.push([name, rows.map(({ row }) => row)]);
  }
  // Not assignment into {}, where a table named __proto__ would vanish.
  return Object.fromEntries(data);
};

/** The `pg_class` OID of each table in `public`, by name: a rename keeps it. */
const readOids = async (
  db: NodePgDatabase,
): Promise<Record<string, string>> => {
  const { rows } = await db.execute<{ name: string; oid: string }>(
    sql`SELECT c.relname AS name, c.oid::pg_catalog.text AS oid
          FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p') AND n.nspname = 'public'`,
  );
  return Object.fromEntries(rows.map(({ name, oid }) => [name, oid]));
};

export const tableOids = (
  stack: StackInfo,
  database: string,
): Promise<Record<string, string>> => withDb(stack, database, readOids);

/**
 * `readData` of `public` and of the temporary tables, under the output
 * settings, and `readOids`. Inside a savepoint it rolls back, so each setting
 * gets back its value and its source. With row security off, a read that a
 * policy would filter fails instead of seeing no change.
 */
const readDataPinned = async (db: NodePgDatabase) => {
  await db.execute(sql`SAVEPOINT read_rows`);
  await db.execute(
    sql`SELECT ${sql.join(
      [...OUTPUT_SETTINGS, ["row_security", "off"]].map(
        ([name, value]) => sql`pg_catalog.set_config(${name}, ${value}, true)`,
      ),
      sql`, `,
    )}`,
  );
  const data = {
    public: await readData(db),
    temp: await readData(db, { temp: true }),
  };
  const oids = await readOids(db);
  await db.execute(sql`ROLLBACK TO SAVEPOINT read_rows`);
  await db.execute(sql`RELEASE SAVEPOINT read_rows`);
  return { data, oids };
};

/**
 * Every row of every table in `public` in its text form, sorted per table:
 * equal dumps hold equal multisets of rows. Sequence positions are not in it.
 */
export const dumpData = async (
  stack: StackInfo,
  database: string,
): Promise<Record<string, string[]>> => {
  const pool = new pg.Pool({
    ...credentials(stack, database),
    max: 1,
    options: TEXT_OUTPUT,
  });
  try {
    return await readData(drizzle(pool));
  } finally {
    await pool.end();
  }
};

const planNode = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  Schema: z.string().optional(),
  get Plans() {
    return z.array(planNode).optional();
  },
});
type PlanNode = z.infer<typeof planNode>;

// A utility statement in the result, such as a rule's NOTIFY, is a bare
// string: it has no plan and writes no table.
const explained = z.array(z.union([z.object({ Plan: planNode }), z.string()]));

/**
 * The tables the one statement in `chunk` writes, as PostgreSQL plans it
 * without running it: one ModifyTable node per data-modifying CTE and per
 * rule action. A write through a parent names only the parent. The chunk is
 * planned as Drizzle sends it: the splitter's text collapses whitespace
 * inside literals and drops comments.
 */
const writeTargets = async (
  db: NodePgDatabase,
  chunk: string,
): Promise<{ schema: string; name: string }[]> => {
  // On its own line, so a leading line comment in the chunk ends before it.
  const { rows } = await db.execute<{ "QUERY PLAN": unknown }>(
    sql.raw(`EXPLAIN (VERBOSE, FORMAT JSON)\n${chunk}`),
  );
  const raw = rows[0]?.["QUERY PLAN"];
  const plans = explained.parse(
    typeof raw === "string" ? JSON.parse(raw) : raw,
  );
  // Keyed by the pair: public."a.b" and "public.a".b join to the same text.
  const targets = new Map<string, { schema: string; name: string }>();
  const visit = (node: PlanNode): void => {
    if (node["Node Type"] === "ModifyTable") {
      const { Schema: schema, "Relation Name": name } = node;
      if (schema === undefined || name === undefined) {
        throw new Error("a ModifyTable node names no table");
      }
      targets.set(JSON.stringify([schema, name]), { schema, name });
    }
    node.Plans?.forEach(visit);
  };
  for (const entry of plans) {
    if (typeof entry !== "string") {
      visit(entry.Plan);
    }
  }
  return [...targets.values()];
};

export type Observed = {
  /** The row writes that changed no row, or no row of a table they write. */
  idle: string[];
  /** The `pg_class` OIDs of the tables of `public` whose rows a row write changed. */
  written: string[];
};

/**
 * `migrateDir` for a folder whose one pending migration is `up`, reading
 * every row before and after each chunk of `up` that holds a row write or a
 * CREATE TABLE ... AS WITH (`observedWrite`), inside the migration's own
 * transaction. Such a write must be alone in its
 * chunk (`writesSharingAChunk`), so the schema changes before it are in both
 * reads. Each table it writes, by its plan, must have a changed row: one
 * statement can write several. Drizzle must send each such chunk once, in
 * order, as it does (`dialect.migrate`): `{ name, text }` with no
 * parameters, through `query`.
 */
export const migrateObserved = async (
  stack: StackInfo,
  database: string,
  folder: string,
  label: string,
  up: string,
): Promise<Observed> => {
  const writes = up.split(BREAKPOINT).flatMap((chunk, i) => {
    const write = splitStatements(chunk).find(observedWrite);
    return write === undefined
      ? []
      : [{ chunk, write, name: `chunk ${i + 1} (${write})` }];
  });
  const observed: Observed = { idle: [], written: [] };
  let next = 0;
  await migrateDir(stack, database, folder, label, (client) => {
    const query = client.query.bind(client) as Query;
    // Reads go to the client itself, so they never reach the observer.
    const db = drizzle(client);
    const read = (when: string, chunk: string) =>
      readDataPinned(db).catch((e: Error) => {
        throw new Error(`the row read ${when} ${chunk} failed: ${e.message}`);
      });
    // EXPLAIN takes the locks the statement's own planning takes, and an
    // error it raises the statement would raise: no savepoint needed.
    const plan = ({ chunk, write, name }: (typeof writes)[number]) =>
      plannable(write)
        ? writeTargets(db, chunk).catch((e: Error) => {
            throw new Error(`planning ${name} failed: ${e.message}`);
          })
        : Promise.resolve([]);
    return (...args) => {
      const [config, values] = args;
      if (
        args.some((arg) => typeof arg === "function") ||
        (typeof config === "object" &&
          config !== null &&
          ("submit" in config || "callback" in config))
      ) {
        throw new Error(
          "Drizzle sent a query with a callback or a submittable, which the observer does not read",
        );
      }
      const text =
        typeof config === "object" && config !== null && "text" in config
          ? config.text
          : undefined;
      if (
        !(
          values === undefined ||
          (Array.isArray(values) && values.length === 0)
        ) ||
        !writes.some(({ chunk }) => chunk === text)
      ) {
        return query(...args);
      }
      if (next === writes.length || writes[next].chunk !== text) {
        throw new Error(
          `Drizzle sent a write chunk out of order or twice: ${String(text)}`,
        );
      }
      const at = writes[next];
      next += 1;
      return (async () => {
        const targets = await plan(at);
        const before = await read("before", at.name);
        const result = await query(...args);
        const after = await read("after", at.name);
        // A CREATE TABLE ... AS need change no row itself: its query may only
        // read, and its new table may sit where the reads do not look.
        if (
          writesRows(at.write) &&
          isDeepStrictEqual(before.data, after.data)
        ) {
          observed.idle.push(at.write);
        } else {
          // A target the reads do not cover (another schema, a view, a
          // foreign table) has no rows to compare.
          for (const { schema, name } of targets) {
            const rows =
              schema === "public"
                ? "public"
                : schema === "pg_temp"
                  ? "temp"
                  : undefined;
            if (
              rows !== undefined &&
              Object.hasOwn(after.data[rows], name) &&
              isDeepStrictEqual(before.data[rows][name], after.data[rows][name])
            ) {
              observed.idle.push(
                `${at.write} (no row of ${schema}.${name} changed)`,
              );
            }
          }
        }
        for (const table of Object.keys(after.data.public)) {
          const oid = after.oids[table];
          if (
            !isDeepStrictEqual(
              before.data.public[table],
              after.data.public[table],
            ) &&
            !observed.written.includes(oid)
          ) {
            observed.written.push(oid);
          }
        }
        return result;
      })();
    };
  });
  if (next < writes.length) {
    throw new Error(
      `${label}: Drizzle never sent ${writes[next].name} as the observer expects`,
    );
  }
  return observed;
};

/**
 * Each table in `public`, by name, as the catalog has it: its OID, its file
 * node, and each column's number, name, type, nullability and default. A
 * replaced table has another OID, a table rewritten in place another file
 * node (a partitioned table has none), a column dropped and added again
 * another number. Its parents and partition bound: a table detached from a
 * parent, or moved to another, takes its rows out of the parent's reads. A
 * table with no columns is in it too: it holds rows. A column whose type is
 * an enum, or a domain or array over one at any depth, carries the enum's
 * labels in order: renaming one changes how stored values read. A
 * partitioned table with no leaf partition below it, at any depth, is left
 * out: it holds no row and can take none, so no seed could cover it.
 */
export const dumpTables = (
  stack: StackInfo,
  database: string,
): Promise<Record<string, string>> =>
  withDb(stack, database, async (db) => {
    const { rows } = await db.execute<{ name: string; entry: string }>(
      sql`WITH RECURSIVE over_enum (type, enum) AS (
            SELECT oid, oid FROM pg_catalog.pg_type WHERE typtype = 'e'
            UNION ALL
            SELECT t.oid, o.enum
              FROM over_enum o
              JOIN pg_catalog.pg_type t
                ON (t.typtype = 'd' AND t.typbasetype = o.type)
                OR (t.typcategory = 'A' AND t.typelem = o.type)
          ), labels (type, labels) AS (
            SELECT o.type, string_agg(quote_literal(e.enumlabel), ' ' ORDER BY e.enumsortorder)
              FROM over_enum o JOIN pg_catalog.pg_enum e ON e.enumtypid = o.enum
             GROUP BY o.type
          )
          SELECT c.relname AS name,
                 format('oid %s, file %s, parents %s, bound %s: %s', c.oid, c.relfilenode,
                        (SELECT string_agg(i.inhparent::pg_catalog.text, ' ' ORDER BY i.inhseqno)
                           FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid),
                        pg_catalog.pg_get_expr(c.relpartbound, c.oid),
                        (SELECT string_agg(format('%s %I %s%s%s%s', a.attnum, a.attname, format_type(a.atttypid, a.atttypmod),
                                                  CASE WHEN a.attnotnull THEN ' not null' ELSE '' END,
                                                  coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), ''),
                                                  coalesce(' labels ' || l.labels, '')),
                                           ', ' ORDER BY a.attnum)
                           FROM pg_catalog.pg_attribute a
                           LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                           LEFT JOIN labels l ON l.type = a.atttypid
                          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)) AS entry
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
           WHERE c.relkind = 'r'
              OR (c.relkind = 'p' AND EXISTS (SELECT FROM pg_catalog.pg_partition_tree(c.oid) t WHERE t.isleaf))`,
    );
    return Object.fromEntries(rows.map(({ name, entry }) => [name, entry]));
  });

/** `pg_dump --schema-only`, run inside the Postgres container; the fixed restrict key keeps dumps comparable. */
export const dumpSchema = (
  stack: { exec(service: string, cmd: readonly string[]): Promise<string> },
  database: string,
): Promise<string> =>
  stack.exec("postgres", [
    "pg_dump",
    "--schema-only",
    "--no-owner",
    "--no-privileges",
    "--restrict-key=harness",
    "-U",
    "admin",
    checkIdentifier(database),
  ]);

const key = (columns: readonly string[]) => [...columns].sort().join(",");

/**
 * Fails unless every table, column, primary key and unique key that the
 * Drizzle schema modules declare exists in `database`. Keys compare by
 * column set, which is what ON CONFLICT targets resolve against. Types,
 * defaults and nullability are not compared.
 */
export const assertDeclaredSchemaExists = async (
  stack: StackInfo,
  schemaModules: readonly Record<string, unknown>[],
  database: string,
  label: string,
): Promise<void> => {
  const [columns, keys] = await withDb(
    stack,
    database,
    async (db) =>
      [
        (
          await db.execute<{ table_name: string; column_name: string }>(
            sql`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`,
          )
        ).rows,
        (
          await db.execute<{
            table_name: string;
            is_primary: boolean;
            cols: string[];
          }>(
            sql`SELECT t.relname AS table_name, i.indisprimary AS is_primary,
                   array_agg(a.attname::text) AS cols
              FROM pg_index i
              JOIN pg_class t ON t.oid = i.indrelid
              JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = 'public'
              JOIN pg_attribute a ON a.attrelid = t.oid
                   AND a.attnum = ANY ((i.indkey::int2[])[0:i.indnkeyatts - 1])
             WHERE i.indisunique AND i.indisvalid
               AND i.indpred IS NULL AND i.indexprs IS NULL
             GROUP BY t.relname, i.indexrelid, i.indisprimary`,
          )
        ).rows,
      ] as const,
  );
  const present = new Set(
    columns.map((c) => `${c.table_name}.${c.column_name}`),
  );
  const tables = new Set(columns.map((c) => c.table_name));
  const primary = new Set(
    keys
      .filter((k) => k.is_primary)
      .map((k) => `${k.table_name}(${key(k.cols)})`),
  );
  const unique = new Set(keys.map((k) => `${k.table_name}(${key(k.cols)})`));

  const declared = [
    ...new Set(schemaModules.flatMap((m) => Object.values(m))),
  ].filter((v) => is(v, PgTable));
  if (declared.length === 0) {
    throw new Error(`${label}: the schema module declares no tables`);
  }
  const missing: string[] = [];
  for (const table of declared) {
    const config = getTableConfig(table);
    if (!tables.has(config.name)) {
      missing.push(`table ${config.name}`);
      continue;
    }
    for (const column of config.columns) {
      if (!present.has(`${config.name}.${column.name}`)) {
        missing.push(`column ${config.name}.${column.name}`);
      }
    }
    const primaryKeys = [
      ...config.columns.filter((c) => c.primary).map((c) => [c.name]),
      ...config.primaryKeys.map((pk) => pk.columns.map((c) => c.name)),
    ];
    for (const cols of primaryKeys) {
      if (!primary.has(`${config.name}(${key(cols)})`)) {
        missing.push(`primary key ${config.name}(${cols.join(", ")})`);
      }
    }
    const uniqueKeys = [
      ...config.columns.filter((c) => c.isUnique).map((c) => [c.name]),
      ...config.uniqueConstraints.map((u) => u.columns.map((c) => c.name)),
      // Partial and expression indexes have no plain column set to compare;
      // the query above leaves them out on the database side too.
      ...config.indexes
        .filter((i) => i.config.unique && i.config.where === undefined)
        .flatMap(({ config: { columns } }) => {
          const names = columns.map((c) =>
            is(c, IndexedColumn) ? c.name : undefined,
          );
          return names.every((n): n is string => n !== undefined)
            ? [names]
            : [];
        }),
    ];
    for (const cols of uniqueKeys) {
      if (!unique.has(`${config.name}(${key(cols)})`)) {
        missing.push(`unique key ${config.name}(${cols.join(", ")})`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `${label}: declared but missing in ${database}: ${missing.join("; ")}`,
    );
  }
};
