/* eslint-disable no-console */
import { Logger } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { dbCredentials } from "./environment.js";
import { backOff } from "exponential-backoff";
import pg, { PoolClient } from "pg";
import { migrationRetry, migratorOptions } from "./lock-timeout.js";
import { MIGRATION_LOCK_SQL, MIGRATION_UNLOCK_SQL } from "./migration-lock.js";

class MyLogger implements Logger {
  logQuery(query: string): void {
    console.log("QUERY:", query);
  }
}

const TOTAL_DB_RESET = process.env.TOTAL_DB_RESET === "true";

const retries = 50;

async function printTableList(client: PoolClient, ID: string): Promise<void> {
  const res = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
  );
  console.log(`=========== ${ID} ============`);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  res.rows.forEach((row) => console.log(row.table_name));
  console.log("==============================");
}

const onClientError = (e: Error) => {
  console.error(`🐘 Migrator connection failed: ${e.message}`);
};

/** Resolves with the client still holding the migration lock. */
async function tryMigrate(pool: pg.Pool, attempt: number): Promise<PoolClient> {
  const client = await pool.connect();
  // The pool's listener covers idle clients only; unheard, a dropped session's `error` ends the process.
  client.on("error", onClientError);
  try {
    const { rows } = await client.query<{ lock_timeout: string; pid: number }>(
      "SELECT current_setting('lock_timeout') AS lock_timeout, pg_backend_pid() AS pid"
    );
    console.log(
      `🔒 Attempt ${attempt}: lock_timeout ${rows[0].lock_timeout}, backend ${rows[0].pid}`
    );
    // Before the reset and before Drizzle reads the journal head, so a down file is either committed or not begun.
    await client.query(MIGRATION_LOCK_SQL);
    await printTableList(client, "BEFORE MIGRATION");
    if (TOTAL_DB_RESET) {
      await dropAllTables(client);
    }

    // Bound to this client, the migration runs in the session read above.
    await migrate(drizzle(client, { logger: new MyLogger() }), {
      migrationsFolder: "./migrations",
    });
  } catch (e) {
    // A failed attempt's session may be dead, mid-transaction or holding the lock: close it rather than pool it.
    client.removeListener("error", onClientError);
    client.release(true);
    throw e;
  }
  return client;
}

/** Runs outside the retried attempt: past the migration's commit, a retry would rerun TOTAL_DB_RESET. */
async function finish(client: PoolClient) {
  try {
    await printTableList(client, "AFTER MIGRATION");
  } catch (e) {
    console.log(`🤷 Could not list tables after migrating: ${String(e)}`);
  }
  try {
    await client.query(MIGRATION_UNLOCK_SQL);
    client.removeListener("error", onClientError);
    client.release();
    console.log("👌 Client released");
  } catch (e) {
    console.log(
      `🤷 Could not release the migration lock (${String(e)}); closing the session instead`
    );
    client.removeListener("error", onClientError);
    client.release(true);
  }
}

async function run(dbCredentials: pg.PoolConfig, pool: pg.Pool) {
  console.log("🥸 Running migrations...");
  console.log(
    `host: ${dbCredentials.host} port: ${dbCredentials.port} db: ${dbCredentials.database} user: ${dbCredentials.user}`
  );
  let attempt = 0;
  const client = await backOff(() => tryMigrate(pool, (attempt += 1)), {
    // 5 s, then 10 s: traffic queued behind a timed-out lock wait drains before the next one.
    startingDelay: 5000,
    maxDelay: 10000,
    numOfAttempts: retries,
    retry: migrationRetry(retries),
  });
  await finish(client);
  console.log("🤩 Migrations complete!");
  if (TOTAL_DB_RESET) {console.log("🔥🔥🔥 Total DB reset!");}
}

async function dropAllTables(client: PoolClient) {
  console.log("🔥 Dropping all tables...");
  // One simple query is one implicit transaction: a failure part-way rolls all three back.
  await client.query(
    "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE"
  );
  console.log("💣 Recreated schema public, dropped schema drizzle");
}

/**
 * Never rejects: any failure, closing the pool included, exits 1, since the
 * callers' `.catch(console.error)` would exit 0.
 */
export async function runMigrations() {
  let pool: pg.Pool | undefined;
  let failed = false;
  try {
    pool = new pg.Pool({
      ...dbCredentials,
      options: migratorOptions(process.env.PGOPTIONS),
    });
    // Without a listener, an idle client's connection error ends the process.
    pool.on("error", (e) => {
      console.error(`🐘 Idle migrator connection failed: ${e.message}`);
    });
    await run(dbCredentials, pool);
  } catch (e) {
    console.error(e);
    failed = true;
  }
  // Ended once: a second end() rejects.
  try {
    await pool?.end();
  } catch (e) {
    if (!failed) {
      console.error(e);
    }
    failed = true;
  }
  if (failed) {
    process.exit(1);
  }
  console.log("👋 Pool closed!");
}
