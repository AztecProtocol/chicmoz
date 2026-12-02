import { describe, expect, it, vi } from "vitest";
import {
  MAX_LOCK_FAILURES,
  migrationRetry,
  migratorOptions,
} from "./lock-timeout.js";

const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
vi.spyOn(console, "error").mockImplementation(() => undefined);

const pgError = (code: string) => Object.assign(new Error(code), { code });
const lastLog = () => String(log.mock.calls.at(-1)?.[0]);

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
  it("retries lock timeouts and deadlocks on one count up to the limit, refused connections past it, and nothing else", () => {
    const retry = migrationRetry(50);
    expect(retry(pgError("ECONNREFUSED"), 1)).toBe(true);
    for (let i = 1; i < MAX_LOCK_FAILURES; i++) {
      expect(retry(pgError(i % 2 ? "40P01" : "55P03"), i + 1)).toBe(true);
    }
    expect(lastLog()).toContain("a deadlock was detected");
    expect(retry(pgError("ECONNREFUSED"), MAX_LOCK_FAILURES + 1)).toBe(true);
    expect(retry(pgError("55P03"), MAX_LOCK_FAILURES + 2)).toBe(false);
    expect(lastLog()).toContain("a lock wait passed lock_timeout");
    expect(lastLog()).toContain("giving up");
    expect(retry(pgError("42P01"), 1)).toBe(false);
    expect(retry(new Error("no code"), 1)).toBe(false);
  });

  it("says it gives up at backOff's attempt limit", () => {
    for (const code of ["55P03", "ECONNREFUSED"]) {
      expect(migrationRetry(3)(pgError(code), 3)).toBe(false);
      expect(lastLog()).toContain("giving up");
    }
  });
});
