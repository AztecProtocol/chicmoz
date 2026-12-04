/**
 * Advisory lock class that the forward migrator and every down file take, with
 * key 0. Down files hold it as a literal, so it never changes. It differs from
 * explorer-api's chain-lock class.
 */
export const MIGRATION_LOCK_CLASS = 1_634_891_045;

// The (int4, int4) form on both sides, so the session and transaction locks conflict.
const KEY = `${MIGRATION_LOCK_CLASS}::int4, 0::int4`;

export const MIGRATION_LOCK_SQL = `SELECT pg_advisory_lock(${KEY})`;
export const MIGRATION_UNLOCK_SQL = `SELECT pg_advisory_unlock(${KEY})`;
export const MIGRATION_XACT_LOCK_SQL = `SELECT pg_advisory_xact_lock(${KEY})`;
