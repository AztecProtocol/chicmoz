import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queries: [] as string[],
  migrate: vi.fn<() => Promise<void>>(),
  /** The 1-based table listing that fails with a lock timeout; 0 for none. */
  failListing: 0,
  /** Each entry fails the first query that contains its text, once. */
  failOnce: [] as { text: string; code: string }[],
  release: vi.fn<(destroy?: boolean) => void>(),
  endError: undefined as Error | undefined,
  poolError: undefined as Error | undefined,
}));

const pgError = (code: string) => Object.assign(new Error(code), { code });

vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate: h.migrate }));

vi.mock("pg", () => {
  const client = {
    query: (text: string) => {
      h.queries.push(text);
      const listings = h.queries.filter((q) => q.includes("table_name"));
      if (text.includes("table_name") && listings.length === h.failListing) {
        return Promise.reject(pgError("55P03"));
      }
      const failure = h.failOnce.findIndex((f) => text.includes(f.text));
      if (failure !== -1) {
        const [{ code }] = h.failOnce.splice(failure, 1);
        return Promise.reject(pgError(code));
      }
      return Promise.resolve({ rows: [{ lock_timeout: "10s", pid: 1 }] });
    },
    on: () => client,
    removeListener: () => client,
    release: h.release,
  };
  class Pool {
    constructor() {
      if (h.poolError) {
        throw h.poolError;
      }
    }
    connect = () => Promise.resolve(client);
    on = () => this;
    end = () => (h.endError ? Promise.reject(h.endError) : Promise.resolve());
  }
  return { default: { Pool } };
});

const exit = vi
  .spyOn(process, "exit")
  .mockImplementation(() => undefined as never);
vi.spyOn(console, "log").mockImplementation(() => undefined);
vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeEach(() => {
  Object.assign(h, {
    queries: [],
    failListing: 0,
    failOnce: [],
    endError: undefined,
    poolError: undefined,
  });
  h.migrate.mockReset().mockResolvedValue(undefined);
  h.release.mockReset();
  exit.mockClear();
  vi.unstubAllEnvs();
  // TOTAL_DB_RESET is read when the module loads.
  vi.resetModules();
});

const runMigrations = async (env: Record<string, string> = {}) => {
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  return (await import("./migrate-db.js")).runMigrations();
};

it("never retries an attempt whose migration committed, so TOTAL_DB_RESET runs once", async () => {
  h.failListing = 2; // the listing after the first attempt's migration
  await runMigrations({ TOTAL_DB_RESET: "true" });

  expect(exit).not.toHaveBeenCalled();
  expect(h.migrate).toHaveBeenCalledTimes(1);
  expect(h.queries.filter((q) => q.startsWith("DROP SCHEMA"))).toHaveLength(1);
  // Room for one 5 s backoff, so a retry fails the counts above rather than the timeout.
}, 15_000);

it("waits 5 s before the first lock retry and 10 s before the next", async () => {
  h.migrate
    .mockRejectedValueOnce(pgError("55P03"))
    .mockRejectedValueOnce(pgError("55P03"));
  const { runMigrations: run } = await import("./migrate-db.js");
  const attempts = () =>
    h.queries.filter((q) => q.includes("current_setting")).length;
  vi.useFakeTimers();
  try {
    const done = run();
    // Each attempt runs within one tick of fake time: attempt 1 fails at 0, attempt 2 at 5 s.
    await vi.advanceTimersByTimeAsync(4_900);
    expect(attempts()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(attempts()).toBe(2);
    await vi.advanceTimersByTimeAsync(9_800);
    expect(attempts()).toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(attempts()).toBe(3);
    await done;
    expect(exit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("retries a wait on the migration lock that passes lock_timeout, before anything else runs", async () => {
  h.failOnce = [{ text: "pg_advisory_lock(", code: "55P03" }];
  const { runMigrations: run } = await import("./migrate-db.js");
  vi.useFakeTimers();
  try {
    const done = run();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } finally {
    vi.useRealTimers();
  }
  expect(exit).not.toHaveBeenCalled();
  expect(h.migrate).toHaveBeenCalledTimes(1);
  expect(h.queries.filter((q) => q.includes("table_name"))).toHaveLength(2);
  expect(h.release.mock.calls).toEqual([[true], []]);
});

it("closes the session, and still succeeds, when the unlock after the commit fails", async () => {
  h.failOnce = [{ text: "pg_advisory_unlock(", code: "57P01" }];
  await runMigrations();

  expect(exit).not.toHaveBeenCalled();
  expect(h.migrate).toHaveBeenCalledTimes(1);
  expect(h.release.mock.calls).toEqual([[true]]);
});

it.each([
  [
    "a failed run whose pool cannot close",
    { migrateFails: true, endFails: true, poolFails: false },
  ],
  [
    "a successful run whose pool cannot close",
    { migrateFails: false, endFails: true, poolFails: false },
  ],
  [
    "a pool that cannot be built",
    { migrateFails: false, endFails: false, poolFails: true },
  ],
])("exits 1 for %s, without rejecting to the caller", async (_, c) => {
  if (c.migrateFails) {
    h.migrate.mockRejectedValue(pgError("42P01"));
  }
  h.endError = c.endFails ? new Error("end failed") : undefined;
  h.poolError = c.poolFails ? new Error("bad config") : undefined;

  await expect(runMigrations()).resolves.toBeUndefined();
  expect(exit).toHaveBeenCalledWith(1);
});
