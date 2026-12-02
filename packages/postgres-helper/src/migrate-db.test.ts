import { expect, it, vi } from "vitest";

const { queries, migrate } = vi.hoisted(() => ({
  queries: [] as string[],
  migrate: vi.fn(() => Promise.resolve()),
}));

vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));

// One client whose second table listing, the first attempt's listing after the migration, hits a lock timeout.
vi.mock("pg", () => {
  const client = {
    query: (text: string) => {
      queries.push(text);
      const listings = queries.filter((q) => q.includes("table_name")).length;
      if (text.includes("table_name") && listings === 2) {
        return Promise.reject(
          Object.assign(new Error("canceling statement due to lock timeout"), {
            code: "55P03",
          }),
        );
      }
      return Promise.resolve({ rows: [{ lock_timeout: "10s", pid: 1 }] });
    },
    release: () => undefined,
  };
  class Pool {
    connect = () => Promise.resolve(client);
    on = () => this;
    end = () => Promise.resolve();
  }
  return { default: { Pool } };
});

it("never retries an attempt whose migration committed, so TOTAL_DB_RESET runs once", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const exit = vi
    .spyOn(process, "exit")
    .mockImplementation(() => undefined as never);
  // Read when the module loads.
  vi.stubEnv("TOTAL_DB_RESET", "true");
  const { runMigrations } = await import("./migrate-db.js");

  await runMigrations();

  expect(exit).not.toHaveBeenCalled();
  expect(migrate).toHaveBeenCalledTimes(1);
  expect(queries.filter((q) => q.startsWith("DROP SCHEMA"))).toHaveLength(1);
});
