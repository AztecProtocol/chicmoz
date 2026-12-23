import {
  MicroserviceBaseSvcState,
  getSvcState,
  type MicroserviceBaseSvc,
} from "@chicmoz-pkg/microservice-base";
import { type DrizzleConfig } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { dbCredentials, getConfigStr } from "./environment.js";

type Db = ReturnType<typeof drizzle>;

let pool: pg.Pool;
let db: Db;
const serviceId = "DB";

const DEFAULT_POOL_CONFIG = {
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
};

/**
 * `transaction` for a database on `pool`, in place of Drizzle's own: that one
 * never releases a client whose BEGIN fails, and gives back to the pool one
 * whose COMMIT or ROLLBACK failed. Here a client goes back only when the
 * transaction is known to have ended.
 */
const transactionOn = (
  pool: pg.Pool,
  drizzleConfig: DrizzleConfig<Record<string, unknown>>,
): Db["transaction"] => {
  const dbs = new WeakMap<pg.PoolClient, Db>();
  const dbOf = (client: pg.PoolClient) => {
    const known = dbs.get(client) ?? drizzle(client, drizzleConfig);
    dbs.set(client, known);
    return known;
  };

  return async (run, config) => {
    const client = await pool.connect();
    let thrown: { error: unknown } | undefined;
    let ended = false;
    try {
      const result = await dbOf(client).transaction(async (tx) => {
        try {
          return await run(tx);
        } catch (error) {
          thrown = { error };
          throw error;
        }
      }, config);
      ended = true;
      return result;
    } catch (error) {
      // Drizzle passes on what `run` threw only once its ROLLBACK succeeded.
      ended = thrown !== undefined && thrown.error === error;
      throw error;
    } finally {
      client.release(!ended);
    }
  };
};

const init = async (
  drizzleConfig: DrizzleConfig<Record<string, unknown>>,
  poolConfig = DEFAULT_POOL_CONFIG,
) => {
  pool = new pg.Pool({
    ...dbCredentials,
    ...poolConfig,
  });

  // The pool stops listening to a client while it is checked out, and an error
  // event that nothing listens to ends the process.
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      // eslint-disable-next-line no-console
      console.error("[POSTGRES] Connection lost", err);
    });
  });
  // An idle client's error, which its own listener has logged.
  pool.on("error", () => undefined);

  db = Object.assign(drizzle(pool, drizzleConfig), {
    transaction: transactionOn(pool, drizzleConfig),
  });

  try {
    const client = await pool.connect();
    client.release();
    // eslint-disable-next-line no-console
    console.log("[POSTGRES] Database connection pool established successfully");
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      "[POSTGRES] Failed to establish database connection pool",
      err,
    );
    throw err;
  }
};

const DB_NOT_READY_MESSAGES = {
  notInitialized: "Database is not initialized",
  shuttingDown: "Database is shutting down",
  down: "Database is down",
  initializing: "Database is initializing",
};

// True for the errors getDb throws while the database service is not up, for
// callers that poll during startup and should wait rather than fail.
export const isDatabaseNotReadyError = (error: unknown) =>
  error instanceof Error &&
  Object.values(DB_NOT_READY_MESSAGES).includes(error.message);

export const getDb = () => {
  let state: MicroserviceBaseSvcState;
  try {
    state = getSvcState(serviceId);
  } catch (error) {
    throw new Error(DB_NOT_READY_MESSAGES.notInitialized);
  }

  if (state !== MicroserviceBaseSvcState.UP) {
    if (state === MicroserviceBaseSvcState.SHUTTING_DOWN) {
      throw new Error(DB_NOT_READY_MESSAGES.shuttingDown);
    } else if (state === MicroserviceBaseSvcState.DOWN) {
      throw new Error(DB_NOT_READY_MESSAGES.down);
    } else if (state === MicroserviceBaseSvcState.INITIALIZING) {
      throw new Error(DB_NOT_READY_MESSAGES.initializing);
    }
  }
  return db;
};

export const getPool = () => {
  if (!pool) {
    throw new Error("Database pool is not initialized");
  }
  return pool;
};

export const generateSvc: (
  drizzleConf: DrizzleConfig<Record<string, unknown>>,
  poolConfig?: typeof DEFAULT_POOL_CONFIG,
) => MicroserviceBaseSvc = (drizzleConf, poolConfig) => ({
  svcId: "DB",
  init: () => init(drizzleConf, poolConfig),
  getConfigStr,
  health: () => getSvcState(serviceId) === MicroserviceBaseSvcState.UP,
  shutdown: async () => {
    await pool.end();
  },
});
