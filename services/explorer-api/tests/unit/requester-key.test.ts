import { createSecretKey, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  requesterDigest,
  requesterKey,
  requesterOf,
} from "../../src/svcs/http-server/requester-key.js";

// One requester is one IPv4 address or one IPv6 /64, whatever form the
// address arrives in; the route test cannot reach most of these forms.
describe("requesterKey", () => {
  it.each([
    ["an IPv4 address", "198.51.100.10", "198.51.100.10"],
    ["an IPv4-mapped address", "::ffff:198.51.100.10", "198.51.100.10"],
    ["an IPv4-mapped address in hex", "::FFFF:c633:1012", "198.51.16.18"],
    ["an IPv6 address", "2001:db8:a:b:c:d:e:f", "2001:db8:a:b::/64"],
    [
      "another address in the same /64",
      "2001:db8:a:b:ffff::1",
      "2001:db8:a:b::/64",
    ],
    [
      "a compressed address ending in digits",
      "2001:db8::1:2:3:4:5",
      "2001:db8:0:1::/64",
    ],
    ["a bracketed IPv6 address", "[2001:db8:a:b::7]", "2001:db8:a:b::/64"],
    [
      "leading zeros and an IPv4 tail",
      "2001:0db8:000a:b::1.2.3.4",
      "2001:db8:a:b::/64",
    ],
    ["the loopback address", "::1", "0:0:0:0::/64"],
    ["a zone id", "fe80::1%eth0", "fe80:0:0:0::/64"],
    ["a zone id inside brackets", "[fe80::1%eth0]", "fe80:0:0:0::/64"],
  ])("keys %s in ip format", (_, value, key) => {
    expect(requesterKey(value, "ip")).toBe(key);
  });

  it.each([
    ["an IPv4 address", "198.51.100.10:46532", "198.51.100.10"],
    [
      "an unbracketed IPv6 address, as some edges write it",
      "2001:DB8:A:B:C:D:E:F:51034",
      "2001:db8:a:b::/64",
    ],
    ["a compressed IPv6 address", "2001:db8:a:b::7:4430", "2001:db8:a:b::/64"],
    [
      "the same compressed text read with a port",
      "2001:db8::1:2:3:4:5",
      "2001:db8:0:0::/64",
    ],
    [
      "a bracketed IPv6 address",
      "[2001:db8:a:b::7]:51034",
      "2001:db8:a:b::/64",
    ],
    ["an IPv4-mapped address in hex", "::ffff:c633:1012:443", "198.51.16.18"],
    ["a zone id", "fe80::1%eth0:80", "fe80:0:0:0::/64"],
  ])("keys %s with its port in ip:port format", (_, value, key) => {
    expect(requesterKey(value, "ip:port")).toBe(key);
  });

  it.each([
    ["ip", "an empty value", ""],
    ["ip", "a word", "unknown"],
    ["ip", "a list of addresses", "198.51.100.10, 203.0.113.5"],
    ["ip", "a host name", "example.org"],
    ["ip", "an address with a port", "198.51.100.10:46532"],
    ["ip", "a bracketed address with a port", "[2001:db8::7]:443"],
    ["ip", "a zone id holding a colon", "2001:db8::1%eth0:123456"],
    ["ip", "an empty zone id", "fe80::1%"],
    ["ip", "a zone id on IPv4", "198.51.100.10%eth0"],
    ["ip", "a zone id outside the brackets", "[fe80::1]%eth0"],
    ["ip:port", "an address without its port", "198.51.100.10"],
    ["ip:port", "port 0", "198.51.100.10:0"],
    ["ip:port", "port 65536", "198.51.100.10:65536"],
    ["ip:port", "a port with a leading zero", "198.51.100.10:080"],
    ["ip:port", "a bracketed IPv4 address", "[198.51.100.10]:80"],
    ["ip:port", "a bracketed address without its port", "[2001:db8::7]"],
    ["ip:port", "an unclosed bracket", "[2001:db8::1:80"],
  ] as const)("refuses, in %s format, %s", (format, _, value) => {
    expect(requesterKey(value, format)).toBeNull();
  });
});

describe("requesterOf", () => {
  const source = { header: "x-client-address", format: "ip" } as const;

  it("keys the connection's address when no header is configured", () => {
    expect(
      requesterOf(
        { headersDistinct: {}, ip: "::ffff:198.51.100.10" },
        undefined,
      ),
    ).toBe("198.51.100.10");
  });

  it.each([
    ["absent", {}],
    ["repeated", { "x-client-address": ["198.51.100.10", "203.0.113.5"] }],
  ])(
    "refuses a configured header that is %s, whatever the connection's address",
    (_, headersDistinct) => {
      expect(
        requesterOf({ headersDistinct, ip: "198.51.100.10" }, source),
      ).toBeNull();
    },
  );

  it("reads only the header's own entry, never an inherited property", () => {
    expect(
      requesterOf(
        { headersDistinct: {} },
        { header: "constructor", format: "ip" },
      ),
    ).toBeNull();
  });
});

// Only the digest is stored: it must be the key's, not the raw value's, and
// depend on the secret.
describe("requesterDigest", () => {
  const secret = createSecretKey(randomBytes(32));
  const digestOf = (address: string, format: "ip" | "ip:port") => {
    const key = requesterKey(address, format);
    if (key === null) {
      throw new Error(`${address} has no requester key`);
    }
    return requesterDigest(key, secret);
  };

  it("is 64 lowercase hex characters that do not contain the address", () => {
    const digest = digestOf("203.0.113.5", "ip");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain("203.0.113.5");
  });

  it.each([
    ["::ffff:203.0.113.5", "ip", "203.0.113.5:40001", "ip:port"],
    ["[2001:db8:a:b::7]:443", "ip:port", "2001:DB8:A:B:0:0:0:9", "ip"],
  ] as const)(
    "gives %s (%s) and %s (%s) one digest",
    (first, firstFormat, second, secondFormat) => {
      expect(digestOf(first, firstFormat)).toBe(digestOf(second, secondFormat));
    },
  );

  it("changes with the secret", () => {
    expect(requesterDigest("203.0.113.5", secret)).not.toBe(
      requesterDigest("203.0.113.5", createSecretKey(randomBytes(32))),
    );
  });
});
