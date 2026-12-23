import { type Socket, createServer } from "node:net";

export const AUTHENTICATION_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
export const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

const message = (type: string, body: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
};

/**
 * An ErrorResponse carrying `code`, as the server writes it: FATAL ends the
 * session, ERROR only the statement.
 */
export const errorResponse = (
  code: string,
  severity: "FATAL" | "ERROR" = "FATAL",
) =>
  message(
    "E",
    Buffer.concat([
      ...[
        ["S", severity],
        ["V", severity],
        ["C", code],
        ["M", `server error ${code}`],
      ].map(([type, value]) => Buffer.from(`${type}${value}\0`)),
      Buffer.from([0]),
    ]),
  );

/** The answer to a statement that returns no rows. */
export const COMPLETED = Buffer.concat([
  message("C", Buffer.from("OK\0")),
  READY_FOR_QUERY,
]);

/** The text of a simple query message. */
export const queryText = (data: Buffer) =>
  data.toString("utf8", 5, data.length - 1);

type Server = { port: number; close: () => Promise<void> };
const servers: Server[] = [];

/**
 * A local stand-in for Postgres: it answers the startup message with
 * `onStartup` (by default, a session) and each later message with `onQuery`.
 */
export const startServer = async ({
  onStartup = (socket) =>
    socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY])),
  onQuery = () => undefined,
}: {
  onStartup?: (socket: Socket) => void;
  onQuery?: (socket: Socket, data: Buffer) => void;
}): Promise<Server> => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let started = false;
    socket.on("data", (data) => {
      if (started) {
        onQuery(socket, data);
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

export const closeServers = async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
};
