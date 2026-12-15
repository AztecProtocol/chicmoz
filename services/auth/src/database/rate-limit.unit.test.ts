import { Logger } from "@chicmoz-pkg/logger-server";
import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RateLimitDb, redisErrorText } from "./rate-limit.js";

// The client's handshake: two CLIENT SETINFO commands, both sent before it is
// ready, each accepting an error reply.
const HANDSHAKE_COMMANDS = 2;

// Enough of a Redis server for the client to connect: every command gets an
// error reply. With `closeWhenReady`, it closes each connection as soon as it
// has answered the handshake.
const startServer = async ({ closeWhenReady = false } = {}) => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    // Counted over everything received, so a command split across reads is
    // answered once it is whole.
    let received = "";
    let answered = 0;
    socket.on("data", (data) => {
      received += data.toString();
      const commands = received.match(/^\*\d+\r\n/gm)?.length ?? 0;
      socket.write("-ERR unknown command\r\n".repeat(commands - answered));
      answered = commands;
      if (closeWhenReady && answered >= HANDSHAKE_COMMANDS) {
        socket.end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    stop: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
};

describe("RateLimitDb", () => {
  it.each([
    {
      loss: "a lost Redis connection",
      closeWhenReady: false,
      lose: (server: { stop: () => Promise<void> }) => server.stop(),
    },
    {
      loss: "a connection Redis closes as soon as it is ready",
      closeWhenReady: true,
      lose: () => Promise.resolve(),
    },
  ])(
    "logs $loss through the logger, and the process stays up",
    async ({ closeWhenReady, lose }) => {
      const logger = new Logger("auth-test");
      const error = vi
        .spyOn(logger, "error")
        .mockImplementation(() => undefined);
      const server = await startServer({ closeWhenReady });
      const db = new RateLimitDb({
        host: "127.0.0.1",
        port: server.port,
        logger,
      });
      try {
        await db.connect();
        await lose(server);

        await vi.waitFor(() => {
          expect(error).toHaveBeenCalledWith(
            "Redis client error: Socket closed unexpectedly",
          );
        });
      } finally {
        await db.disconnect().catch(() => undefined);
        await server.stop();
      }
    },
  );

  // Startup fails rather than waiting for Redis: with a listener already
  // attached, the client would retry instead and connect() would not settle.
  it("rejects connect() when Redis refuses the first connection", async () => {
    const logger = new Logger("auth-test");
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const server = await startServer();
    await server.stop();
    const db = new RateLimitDb({
      host: "127.0.0.1",
      port: server.port,
      logger,
    });
    // Runs even when the test times out, which leaves connect() pending.
    onTestFinished(() => db.disconnect().catch(() => undefined));

    await expect(db.connect()).rejects.toThrow("ECONNREFUSED");
  });

  // What Node gives when every address of a host such as localhost refuses.
  it("words an error with an empty message by its code", () => {
    const refused = Object.assign(
      new AggregateError([new Error("connect ECONNREFUSED ::1:6379")], ""),
      { code: "ECONNREFUSED" },
    );

    expect(redisErrorText(refused)).toBe("ECONNREFUSED");
  });
});
