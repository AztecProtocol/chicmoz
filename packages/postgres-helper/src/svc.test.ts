import { type MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import { sql } from "drizzle-orm";
import { type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTHENTICATION_OK,
  COMPLETED,
  READY_FOR_QUERY,
  closeServers,
  errorResponse,
  queryText,
  startServer,
} from "./test-support/fake-postgres.js";

vi.mock("@chicmoz-pkg/microservice-base", () => ({
  MicroserviceBaseSvcState: { UP: "UP" },
  getSvcState: () => "UP",
}));

type Answer = (socket: Socket) => void;

const completed: Answer = (socket) => socket.write(COMPLETED);
const hangUp: Answer = (socket) => socket.destroy();
const refused: Answer = (socket) =>
  socket.write(
    Buffer.concat([errorResponse("23505", "ERROR"), READY_FOR_QUERY]),
  );

let service: MicroserviceBaseSvc | undefined;

/**
 * The database service with a pool of one connection, on a server that
 * answers each statement with the first answer left for its first word.
 */
const startDatabase = async (answers: Record<string, Answer[]> = {}) => {
  const statements: string[] = [];
  const sockets: Socket[] = [];
  const { port } = await startServer({
    onStartup: (socket) => {
      sockets.push(socket);
      socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
    },
    onQuery: (socket, data) => {
      if (data.toString("utf8", 0, 1) !== "Q") {
        return;
      }
      const statement = queryText(data);
      statements.push(statement);
      const answer = answers[statement.split(" ")[0]]?.shift() ?? completed;
      answer(socket);
    },
  });
  vi.stubEnv("POSTGRES_IP", "127.0.0.1");
  vi.stubEnv("POSTGRES_PORT", String(port));
  vi.stubEnv("POSTGRES_DB_NAME", "test");
  // The credentials are read at import.
  vi.resetModules();
  const { generateSvc, getDb } = await import("./svc.js");
  service = generateSvc(
    { schema: {} },
    { max: 1, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 500 },
  );
  await service.init();
  return { getDb, statements, sockets };
};

const select = sql`select 1`;

// An error event that nothing listens to is an uncaught exception, which ends
// the process, and fails the run here.
describe("a transaction of the database service", () => {
  const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
  vi.spyOn(console, "log").mockReturnValue(undefined);

  afterEach(async () => {
    await service?.shutdown();
    service = undefined;
    await closeServers();
    vi.unstubAllEnvs();
    logged.mockClear();
  });

  it("runs with its settings, returns what its callback returns, and leaves its connection to the next one", async () => {
    const { getDb, statements, sockets } = await startDatabase();

    const result = await getDb().transaction(
      async (tx) => {
        await tx.execute(select);
        return "done";
      },
      { isolationLevel: "serializable" },
    );

    expect(result).toBe("done");
    expect(statements).toEqual([
      "begin isolation level serializable",
      "select 1",
      "commit",
    ]);
    await getDb().transaction((tx) => tx.execute(select));
    expect(sockets).toHaveLength(1);
  });

  it("rejects when its connection is lost while no statement runs, and the next one gets a new connection", async () => {
    const { getDb, statements, sockets } = await startDatabase();

    const lost = getDb().transaction(async (tx) => {
      sockets[0].destroy();
      await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1));
      await tx.execute(select);
    });

    await expect(lost).rejects.toThrow("not queryable");
    statements.length = 0;
    await getDb().transaction((tx) => tx.execute(select));
    expect(statements).toEqual(["begin", "select 1", "commit"]);
    expect(sockets).toHaveLength(2);
  });

  it.each<[string, Record<string, Answer[]>]>([
    ["the connection is lost in its begin", { begin: [hangUp] }],
    ["the server refuses its commit", { commit: [refused] }],
    [
      "the server refuses its rollback",
      { select: [refused], rollback: [refused] },
    ],
  ])(
    "does not leave its connection to the next one when %s",
    async (_, answers) => {
      const { getDb, sockets } = await startDatabase(answers);
      const run = () => getDb().transaction((tx) => tx.execute(select));

      await expect(run()).rejects.toThrow();

      await run();
      expect(sockets).toHaveLength(2);
    },
  );

  it("leaves its connection to the next one when a statement is refused and rolled back", async () => {
    const { getDb, statements, sockets } = await startDatabase({
      select: [refused],
    });
    const run = () => getDb().transaction((tx) => tx.execute(select));

    await expect(run()).rejects.toMatchObject({ code: "23505" });
    await run();

    expect(statements).toEqual([
      "begin",
      "select 1",
      "rollback",
      "begin",
      "select 1",
      "commit",
    ]);
    expect(sockets).toHaveLength(1);
  });

  it("logs the loss of an idle connection once", async () => {
    const { getDb, sockets } = await startDatabase();
    await getDb().execute(select);

    sockets[0].destroy();

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    await getDb().execute(select);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
