import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The route tests run one valid configuration; these are the start-up rules
// that keep a wrong one from keying requesters on the wrong value.
describe("client address and deadline settings", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("PUBLIC_API_KEY", "temporary-api-key");
    vi.stubEnv("L2_NETWORK_ID", "TESTNET");
    vi.stubEnv("CLIENT_ADDRESS_HEADER", undefined);
    vi.stubEnv("CLIENT_ADDRESS_HEADER_FORMAT", undefined);
    vi.stubEnv("SOURCE_VERIFICATION_DEADLINE_MINUTES", undefined);
    vi.stubEnv("CLIENT_ADDRESS_DIGEST_KEY", randomBytes(32).toString("base64"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const load = async (env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    return import("../../src/environment.js");
  };

  it("reads the empty values of the example env file as unset, digesting with a key of its own", async () => {
    const env = await load({
      CLIENT_ADDRESS_HEADER: "",
      CLIENT_ADDRESS_HEADER_FORMAT: "",
      SOURCE_VERIFICATION_DEADLINE_MINUTES: "",
      CLIENT_ADDRESS_DIGEST_KEY: "",
    });

    expect(env.CLIENT_ADDRESS).toBeUndefined();
    expect(env.SOURCE_VERIFICATION_DEADLINE_MINUTES).toBe(180);
    expect(env.CLIENT_ADDRESS_DIGEST_KEY.symmetricKeySize).toBe(32);
  });

  it.each([
    ["the header set and the digest key unset", "X-Client", ""],
    [
      "the header set and the digest key shorter than 32 characters",
      "X-Client",
      "short-digest-key-value",
    ],
    [
      "no header and the digest key shorter than 32 characters",
      "",
      "short-digest-key-value",
    ],
  ])(
    "refuses to start with %s, naming the setting and no value",
    async (_, header, key) => {
      const error: unknown = await load({
        CLIENT_ADDRESS_HEADER: header,
        CLIENT_ADDRESS_HEADER_FORMAT: header === "" ? "" : "ip",
        CLIENT_ADDRESS_DIGEST_KEY: key,
      }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(Error);
      const { message } = error as Error;
      expect(message).toContain("CLIENT_ADDRESS_DIGEST_KEY");
      expect(message).not.toContain("short-digest-key-value");
    },
  );

  it.each(["10", "43200"])(
    "accepts a header with its format, named in lowercase, and a deadline of %s",
    async (deadline) => {
      const env = await load({
        CLIENT_ADDRESS_HEADER: "X-Client-Address",
        CLIENT_ADDRESS_HEADER_FORMAT: "ip:port",
        SOURCE_VERIFICATION_DEADLINE_MINUTES: deadline,
      });

      expect(env.CLIENT_ADDRESS).toEqual({
        header: "x-client-address",
        format: "ip:port",
      });
      expect(env.SOURCE_VERIFICATION_DEADLINE_MINUTES).toBe(Number(deadline));
    },
  );

  it.each([
    ["a header without its format", { CLIENT_ADDRESS_HEADER: "X-Client" }],
    ["a format without its header", { CLIENT_ADDRESS_HEADER_FORMAT: "ip" }],
    [
      "X-Forwarded-For",
      {
        CLIENT_ADDRESS_HEADER: "X-Forwarded-For",
        CLIENT_ADDRESS_HEADER_FORMAT: "ip",
      },
    ],
    [
      "Forwarded",
      {
        CLIENT_ADDRESS_HEADER: "FORWARDED",
        CLIENT_ADDRESS_HEADER_FORMAT: "ip",
      },
    ],
    [
      "a name that is not a header token",
      { CLIENT_ADDRESS_HEADER: "X Client", CLIENT_ADDRESS_HEADER_FORMAT: "ip" },
    ],
    [
      "an unknown format",
      {
        CLIENT_ADDRESS_HEADER: "X-Client",
        CLIENT_ADDRESS_HEADER_FORMAT: "port",
      },
    ],
    [
      "a deadline under 10 minutes",
      { SOURCE_VERIFICATION_DEADLINE_MINUTES: "9" },
    ],
    [
      "a deadline over 30 days",
      { SOURCE_VERIFICATION_DEADLINE_MINUTES: "43201" },
    ],
    ["a fractional deadline", { SOURCE_VERIFICATION_DEADLINE_MINUTES: "10.5" }],
  ])("refuses to start with %s", async (_, env) => {
    await expect(load(env)).rejects.toThrow();
  });
});
