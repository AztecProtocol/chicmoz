import { type Server, type Socket, connect, createServer } from "node:net";

export type PostgresProxy = {
  host: string;
  port: number;
  /** Ends every connection and listens no more, so a new one is refused, until `restore`. */
  refuse(): Promise<void>;
  /** Ends every connection and leaves new ones unanswered, until `restore`. */
  blackhole(): void;
  /** Forwards new connections again, ends the unanswered ones, and drops a pending cut. */
  restore(): Promise<void>;
  /** Closes the next connection to send anything, before it is forwarded. */
  cutNext(): void;
  close(): Promise<void>;
};

const HOST = "127.0.0.1";

const listen = (server: Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

/** A TCP proxy to Postgres that can fail the connections through it on demand. */
export const startPostgresProxy = async (target: {
  host: string;
  port: number;
}): Promise<PostgresProxy> => {
  const open = new Set<Socket>();
  const unansweredSockets = new Set<Socket>();
  let unanswered = false;
  let cut = false;

  const server = createServer((client) => {
    open.add(client);
    client.on("close", () => {
      open.delete(client);
      unansweredSockets.delete(client);
    });
    client.on("error", () => client.destroy());
    if (unanswered) {
      unansweredSockets.add(client);
      return;
    }
    const upstream = connect(target.port, target.host);
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.on("error", drop);
    upstream.on("close", drop);
    client.on("close", () => upstream.destroy());
    client.on("data", (chunk: Buffer) => {
      if (cut) {
        cut = false;
        // Without `drop`, which would reset the client before its close is sent.
        upstream.off("close", drop).off("error", drop);
        upstream.on("error", () => undefined);
        upstream.destroy();
        client.end();
        return;
      }
      upstream.write(chunk);
    });
    upstream.pipe(client);
  });
  await listen(server, 0);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the proxy has no TCP address");
  }
  const { port } = address;

  const endAll = () => {
    for (const socket of open) {
      socket.destroy();
    }
  };

  return {
    host: HOST,
    port,
    refuse: async () => {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      endAll();
      await closed;
    },
    blackhole: () => {
      unanswered = true;
      endAll();
    },
    restore: async () => {
      unanswered = false;
      cut = false;
      for (const socket of unansweredSockets) {
        socket.destroy();
      }
      if (!server.listening) {
        await listen(server, port);
      }
    },
    cutNext: () => {
      cut = true;
    },
    close: async () => {
      const closed = server.listening
        ? new Promise<void>((resolve) => server.close(() => resolve()))
        : Promise.resolve();
      endAll();
      await closed;
    },
  };
};
