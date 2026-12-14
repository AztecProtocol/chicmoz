import pg from "pg";

// SQLSTATEs with which the server ends or refuses a session: admin_shutdown,
// crash_shutdown, cannot_connect_now, too_many_connections.
const SESSION_SQLSTATES = new Set(["57P01", "57P02", "57P03", "53300"]);

// Node's socket errors for a server that cannot be reached or that dropped
// the connection. ENOTFOUND is left out: a name that does not resolve is a
// setting, not an outage.
const SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

// pg and pg-pool raise these as plain Errors with no code, so only their text
// tells them apart. The last is a query on a client whose connection already
// failed, such as Drizzle's rollback after a transaction lost its connection.
const DRIVER_MESSAGES = new Set([
  "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout",
  "timeout exceeded when trying to connect",
  "Client has encountered a connection error and is not queryable",
]);

/**
 * Whether `error` is the database connection failing rather than the
 * statement: the server ended or refused the session, the socket failed, or
 * no connection came in time. The same statement may succeed on a later try;
 * a constraint, a malformed value or a programming error will not.
 */
export const isDatabaseConnectionError = (error: unknown): boolean => {
  if (error instanceof pg.DatabaseError) {
    return error.code !== undefined && SESSION_SQLSTATES.has(error.code);
  }
  if (!(error instanceof Error)) {
    return false;
  }
  const { code } = error as NodeJS.ErrnoException;
  if (code !== undefined) {
    return SOCKET_CODES.has(code);
  }
  return (
    Object.getPrototypeOf(error) === Error.prototype &&
    DRIVER_MESSAGES.has(error.message)
  );
};
