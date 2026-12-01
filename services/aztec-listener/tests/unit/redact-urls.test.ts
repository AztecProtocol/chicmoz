import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { redactError } from "../../src/svcs/poller/network-client/redact-urls.js";

vi.mock("../../src/environment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/environment.js")>()),
  AZTEC_RPC_URLS: [
    { name: "keyed", url: "http://rpc-node:8080/v1/key456secret" },
    { name: "by-ip", url: "http://192.0.2.10:8080" },
  ],
}));

const NODE_URL = "https://node.example/v1/key123secret";
const LEAK = /node\.example|key123secret|rpc-node|key456secret|192\.0\.2\.10/;
const everything = (value: unknown) => inspect(value, { depth: Infinity });

describe("redactError", () => {
  it("redacts a DOMException, whose message has no setter, in place", () => {
    const timeout = new DOMException(
      `timed out on ${NODE_URL}`,
      "TimeoutError",
    );

    const redacted = redactError(timeout);

    expect(redacted).toBe(timeout);
    expect(redacted).toBeInstanceOf(DOMException);
    expect(redacted.name).toBe("TimeoutError");
    expect(redacted.message).toBe("timed out on <url>");
    expect(inspect(redacted)).not.toMatch(LEAK);
  });

  it("keeps an Error and redacts its stack and its cause chain", () => {
    const root = new Error(`connect to ${NODE_URL} refused`);
    const cause = new Error("socket closed", { cause: root });
    const error = new TypeError(`fetch ${NODE_URL} failed`, { cause });

    const redacted = redactError(error);

    expect(redacted).toBe(error);
    expect(redacted).toBeInstanceOf(TypeError);
    expect(redacted.message).toBe("fetch <url> failed");
    expect(redacted.cause).toBe(cause);
    expect(root.message).toBe("connect to <url> refused");
    expect(redacted.stack).toMatch(/^TypeError: fetch <url> failed\n/);
    expect(root.stack).toMatch(/^Error: connect to <url> refused\n/);
    expect(everything(redacted)).not.toMatch(LEAK);
  });

  it("stands a redacted copy, with its name and code, in for a frozen error", () => {
    const frozen = Object.freeze(
      Object.assign(new TypeError(`connect to ${NODE_URL} refused`), {
        code: "ECONNREFUSED",
        errno: -111,
      }),
    );

    const redacted = redactError(frozen);

    expect(redacted).not.toBe(frozen);
    expect(redacted).toMatchObject({
      name: "TypeError",
      message: "connect to <url> refused",
      code: "ECONNREFUSED",
      errno: -111,
    });
    expect(everything(redacted)).not.toMatch(LEAK);
  });

  it("leaves no path to an unredacted error in a frozen cyclic cause chain", () => {
    const inner = new Error(`refused by ${NODE_URL}`);
    const outer = new Error("probe failed", { cause: inner });
    inner.cause = outer;
    Object.freeze(inner);
    Object.freeze(outer);

    const redacted = redactError(outer);

    expect(redacted.message).toBe("probe failed");
    expect(redacted.cause).toMatchObject({
      message: "refused by <url>",
      cause: "<dropped: cyclic or too deep>",
    });
    expect(everything(redacted)).not.toMatch(LEAK);
  });

  it("redacts each error an AggregateError holds", () => {
    const error = new AggregateError(
      [
        new Error("connect ECONNREFUSED ::1:443"),
        new Error(`connect to ${NODE_URL} refused`),
      ],
      "fetch failed",
    );

    const redacted = redactError(error);

    expect(redacted).toBe(error);
    expect(error.errors.map((inner: Error) => inner.message)).toEqual([
      "connect ECONNREFUSED ::1:443",
      "connect to <url> refused",
    ]);
    expect(everything(redacted)).not.toMatch(LEAK);
  });

  it("redacts a copy of an undici socket error's socket, keeping the original", () => {
    const socket = {
      remoteAddress: "192.0.2.10",
      remotePort: 8080,
      bytesRead: 0,
    };
    const cause = Object.assign(new Error("other side closed"), {
      code: "UND_ERR_SOCKET",
      socket,
    });

    const redacted = redactError(new TypeError("fetch failed", { cause }));

    expect(redacted.cause).toMatchObject({
      code: "UND_ERR_SOCKET",
      socket: { remoteAddress: "<url>", remotePort: 8080, bytesRead: 0 },
    });
    expect(socket.remoteAddress).toBe("192.0.2.10");
    expect(everything(redacted)).not.toMatch(LEAK);
  });

  it("redacts plain data in the cause of a frozen error", () => {
    const frozen = Object.freeze(
      new Error("probe failed", { cause: { url: NODE_URL } }),
    );

    const redacted = redactError(frozen);

    expect(redacted).not.toBe(frozen);
    expect(redacted.cause).toEqual({ url: "<url>" });
  });

  it("redacts a cause shaped like the SDK's JSON-RPC error", () => {
    const cause = {
      code: -32000,
      message: `Error fetching from host ${NODE_URL}`,
      data: new Error(`refused by ${NODE_URL}`),
    };

    const redacted = redactError(new Error("fetch failed", { cause }));

    expect(redacted.cause).toMatchObject({
      code: -32000,
      message: "Error fetching from host <url>",
    });
    expect(everything(redacted)).not.toMatch(LEAK);
  });

  it("redacts the URL or the node host an error names in its own fields", () => {
    const invalid = (() => {
      try {
        return new URL("https://node.example:99999/v1/key123secret");
      } catch (e) {
        return e;
      }
    })();
    const lookup = Object.assign(new Error("getaddrinfo ENOTFOUND rpc-node"), {
      code: "ENOTFOUND",
      syscall: "getaddrinfo",
      hostname: "rpc-node",
    });

    expect(redactError(invalid)).toMatchObject({
      code: "ERR_INVALID_URL",
      input: "<url>",
    });
    expect(redactError(lookup)).toMatchObject({
      code: "ENOTFOUND",
      syscall: "getaddrinfo",
      hostname: "<url>",
    });
  });

  it("returns an Error, and never throws, for a value it cannot read", () => {
    const unreadable = Object.defineProperty(
      new DOMException("timed out", "TimeoutError"),
      "message",
      {
        get: () => {
          throw new TypeError(`no message for ${NODE_URL}`);
        },
      },
    );
    const numbered = Object.assign(new Error("x"), { message: 42 });

    expect(redactError(Object.create(null))).toBeInstanceOf(Error);
    const dropped = redactError(unreadable);
    expect(dropped).toMatchObject({
      name: "TimeoutError",
      message: "The error was dropped: redacting it failed (TypeError)",
    });
    expect(everything(dropped)).not.toMatch(LEAK);
    expect(redactError(numbered)).toBe(numbered);
  });
});
