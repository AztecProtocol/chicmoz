import { type Socket, createServer } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { isDatabaseConnectionError } from "./connection-error.js";

const AUTHENTICATION_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

/** A FATAL ErrorResponse carrying `code`, as the server writes it. */
const errorResponse = (code: string) => {
  const fields = Buffer.concat([
    ...[
      ["S", "FATAL"],
      ["V", "FATAL"],
      ["C", code],
      ["M", `server error ${code}`],
    ].map(([type, value]) => Buffer.from(`${type}${value}\0`)),
    Buffer.from([0]),
  ]);
  const length = Buffer.alloc(4);
  length.writeInt32BE(fields.length + 4);
  return Buffer.concat([Buffer.from("E"), length, fields]);
};

type Server = { port: number; close: () => Promise<void> };
const servers: Server[] = [];
const pools: pg.Pool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/**
 * A local stand-in for Postgres: it answers the startup message with
 * `onStartup` (by default, a session) and each later message with `onQuery`.
 */
const startServer = async ({
  onStartup = (socket) =>
    socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY])),
  onQuery = () => undefined,
}: {
  onStartup?: (socket: Socket) => void;
  onQuery?: (socket: Socket) => void;
}): Promise<Server> => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let started = false;
    socket.on("data", () => {
      if (started) {
        onQuery(socket);
        return;
      }
      started = true;
      onStartup(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no TCP address");
  }
  const handle = {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
  servers.push(handle);
  return handle;
};

const poolOn = (port: number, options: pg.PoolConfig = {}) => {
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port,
    user: "test",
    database: "test",
    connectionTimeoutMillis: 200,
    ...options,
  });
  pool.on("error", () => undefined);
  pools.push(pool);
  return pool;
};

const rejection = async (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );

/** What pg rejects a query with on a server that behaves as given. */
const queryError = async (behaviour: Parameters<typeof startServer>[0]) => {
  const { port } = await startServer(behaviour);
  return rejection(poolOn(port).query("SELECT 1"));
};

/** An error the server sent, as pg delivers it. */
const fromServer = (code: string) =>
  Object.assign(new pg.DatabaseError(`server error ${code}`, 0, "error"), {
    code,
  });

/** A socket error, as Node delivers it. */
const fromSocket = (code: string) =>
  Object.assign(new Error(`socket error ${code}`), { code });

describe("isDatabaseConnectionError, on errors the installed driver raises", () => {
  it.each([
    ["57P01", "admin_shutdown"],
    ["57P02", "crash_shutdown"],
  ])(
    "is true when the server ends a session under a query (%s, %s)",
    async (code) => {
      const error = await queryError({
        onQuery: (socket) => socket.end(errorResponse(code)),
      });

      expect(error).toMatchObject({ code });
      expect(isDatabaseConnectionError(error)).toBe(true);
    },
  );

  it.each([
    ["57P03", "cannot_connect_now"],
    ["53300", "too_many_connections"],
  ])(
    "is true when the server refuses a session at its start (%s, %s)",
    async (code) => {
      const error = await queryError({
        onStartup: (socket) => socket.end(errorResponse(code)),
      });

      expect(error).toMatchObject({ code });
      expect(isDatabaseConnectionError(error)).toBe(true);
    },
  );

  it("is true when the connection ends under a query", async () => {
    const error = await queryError({ onQuery: (socket) => socket.end() });

    expect(error).toMatchObject({
      message: "Connection terminated unexpectedly",
    });
    expect(isDatabaseConnectionError(error)).toBe(true);
  });

  it("is true when a checked-out client is queried after its connection failed (a rollback)", async () => {
    const { port } = await startServer({
      onQuery: (socket) => socket.end(),
    });
    const client = await poolOn(port).connect();
    client.on("error", () => undefined);
    try {
      await rejection(client.query("BEGIN"));

      const error = await rejection(client.query("ROLLBACK"));

      expect(error).toMatchObject({
        message:
          "Client has encountered a connection error and is not queryable",
      });
      expect(isDatabaseConnectionError(error)).toBe(true);
    } finally {
      client.release(true);
    }
  });

  it("is true when a new connection is never answered", async () => {
    const error = await queryError({ onStartup: () => undefined });

    expect(error).toMatchObject({
      message: "Connection terminated due to connection timeout",
    });
    expect(isDatabaseConnectionError(error)).toBe(true);
  });

  it("is true when no pooled connection frees within the pool's timeout", async () => {
    const { port } = await startServer({});
    const pool = poolOn(port, { max: 1 });
    const held = await pool.connect();
    try {
      const error = await rejection(pool.query("SELECT 1"));

      expect(error).toMatchObject({
        message: "timeout exceeded when trying to connect",
      });
      expect(isDatabaseConnectionError(error)).toBe(true);
    } finally {
      held.release();
    }
  });

  it("is true when the connection is refused", async () => {
    const { port, close } = await startServer({});
    await close();

    const error = await rejection(poolOn(port).query("SELECT 1"));

    expect(error).toMatchObject({ code: "ECONNREFUSED" });
    expect(isDatabaseConnectionError(error)).toBe(true);
  });

  it("is false when the server refuses a statement but keeps the session", async () => {
    const error = await queryError({
      onQuery: (socket) =>
        socket.write(Buffer.concat([errorResponse("23505"), READY_FOR_QUERY])),
    });

    expect(error).toMatchObject({ code: "23505" });
    expect(isDatabaseConnectionError(error)).toBe(false);
  });
});

describe("isDatabaseConnectionError, on errors built as the driver builds them", () => {
  it.each([
    ["the connection was reset", fromSocket("ECONNRESET")],
    ["the connection timed out", fromSocket("ETIMEDOUT")],
    ["the connection was closed under a write", fromSocket("EPIPE")],
    ["the host is unreachable", fromSocket("EHOSTUNREACH")],
    ["the network is unreachable", fromSocket("ENETUNREACH")],
    ["the name lookup failed for now", fromSocket("EAI_AGAIN")],
  ])("is true when %s", (_, error) => {
    expect(isDatabaseConnectionError(error)).toBe(true);
  });

  it.each([
    ["a check violation", fromServer("23514")],
    ["a malformed value", fromServer("22P02")],
    ["a serialization failure", fromServer("40001")],
    ["a cancelled statement", fromServer("57014")],
    ["a protocol violation", fromServer("08P01")],
    ["a name that does not resolve", fromSocket("ENOTFOUND")],
    [
      "a programming error",
      new TypeError("Connection terminated unexpectedly"),
    ],
    [
      "an error naming a socket code it does not carry",
      new Error("ECONNRESET"),
    ],
    [
      "a server error whose text is a driver message",
      Object.assign(
        new pg.DatabaseError("Connection terminated unexpectedly", 0, "error"),
        { code: "XX000" },
      ),
    ],
    ["a value that is not an error", { code: "ECONNRESET" }],
  ])("is false for %s", (_, error) => {
    expect(isDatabaseConnectionError(error)).toBe(false);
  });
});
