import { describe, expect, it, vi } from "vitest";
import {
  MAX_LOCK_TIMEOUTS,
  migrationRetry,
  migratorOptions,
} from "./lock-timeout.js";

vi.spyOn(console, "log").mockImplementation(() => undefined);
vi.spyOn(console, "error").mockImplementation(() => undefined);

const pgError = (code: string) => Object.assign(new Error(code), { code });

describe("migratorOptions", () => {
  it("keeps PGOPTIONS but sets lock_timeout last, so PGOPTIONS cannot lift the bound", () => {
    // The caller passes PGOPTIONS; the environment must not leak in.
    vi.stubEnv("PGOPTIONS", "-c lock_timeout=0");
    expect(migratorOptions(undefined)).toBe("-c lock_timeout=10s");
    vi.unstubAllEnvs();
    expect(migratorOptions("-c lock_timeout=0 -c work_mem=64MB")).toBe(
      "-c lock_timeout=0 -c work_mem=64MB -c lock_timeout=10s",
    );
  });
});

describe("migrationRetry", () => {
  it("retries lock timeouts up to the limit, refused connections past it, and nothing else", () => {
    const retry = migrationRetry(50);
    expect(retry(pgError("ECONNREFUSED"), 1)).toBe(true);
    for (let i = 1; i < MAX_LOCK_TIMEOUTS; i++) {
      expect(retry(pgError("55P03"), i + 1)).toBe(true);
    }
    expect(retry(pgError("ECONNREFUSED"), MAX_LOCK_TIMEOUTS + 1)).toBe(true);
    expect(retry(pgError("55P03"), MAX_LOCK_TIMEOUTS + 2)).toBe(false);
    expect(retry(pgError("42P01"), 1)).toBe(false);
    expect(retry(new Error("no code"), 1)).toBe(false);
  });
});
