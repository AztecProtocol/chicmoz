import { type KeyObject, createHmac } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";

export type AddressFormat = "ip" | "ip:port";

/** Where the client's address comes from when the API sits behind an edge: one request header, named in lowercase, written as `format`. */
export type ClientAddressSource = { header: string; format: AddressFormat };

const BRACKETED = /^\[([^\]]*)\](?::([^:]*))?$/;
const PORT = /^[1-9]\d{0,4}$/;
const ZONE = /^[0-9A-Za-z._~-]+$/;
const DOTTED_TAIL = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

const isPort = (text: string) => PORT.test(text) && Number(text) <= 65535;

/** The eight 16-bit groups of an address `isIPv6` accepts. */
const groupsOf = (ipv6: string): number[] => {
  let text = ipv6;
  const dotted = DOTTED_TAIL.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parse = (part: string) =>
    part === "" ? [] : part.split(":").map((group) => parseInt(group, 16));
  const [head, tail] = text.split("::");
  if (tail === undefined) {
    return parse(head);
  }
  const before = parse(head);
  const after = parse(tail);
  return [
    ...before,
    ...Array<number>(8 - before.length - after.length).fill(0),
    ...after,
  ];
};

/** `address` without its zone id, if it is an IP address; null otherwise. */
const withoutZone = (address: string): string | null => {
  const [ip, zone, ...rest] = address.split("%");
  if (rest.length > 0 || (zone !== undefined && !ZONE.test(zone))) {
    return null;
  }
  if (zone !== undefined) {
    return isIPv6(ip) ? ip : null;
  }
  return isIPv4(ip) || isIPv6(ip) ? ip : null;
};

const keyOf = (ip: string): string => {
  if (isIPv4(ip)) {
    return ip;
  }
  const groups = groupsOf(ip);
  // ::ffff:0:0/96 is an IPv4 client seen through a dual-stack socket or edge.
  if (
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff
  ) {
    return [
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    ].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
};

/**
 * The key one requester's source verification requests are counted under:
 * an IPv4 address, or the /64 of an IPv6 one, since one host can use every
 * address in its /64. `address` is one address written as `format` says; an
 * IPv6 address may be bracketed, and in `ip:port` it may also be followed by
 * the port without brackets, as some edges write it. Null for anything else.
 */
export const requesterKey = (
  address: string,
  format: AddressFormat,
): string | null => {
  const bracketed = BRACKETED.exec(address);
  let ip: string | null;
  if (bracketed) {
    const [, inner, port] = bracketed;
    const portAsFormatSays =
      format === "ip" ? port === undefined : port !== undefined && isPort(port);
    ip = portAsFormatSays ? withoutZone(inner) : null;
    if (ip !== null && !isIPv6(ip)) {
      return null;
    }
  } else if (format === "ip") {
    ip = withoutZone(address);
  } else {
    // Bare IPv6 and IPv6 with a port appended can be the same text, so the
    // format, not the text, says the last group is a port.
    const colon = address.lastIndexOf(":");
    ip =
      colon > 0 && isPort(address.slice(colon + 1))
        ? withoutZone(address.slice(0, colon))
        : null;
  }
  return ip === null ? null : keyOf(ip);
};

/**
 * The requester key of a request: from `source.header` when one is given,
 * which must arrive exactly once (`headersDistinct` keeps every occurrence the
 * parser kept, where `req.get` joins some and drops others), else from the
 * connection's address.
 */
export const requesterOf = (
  req: {
    headersDistinct: Partial<Record<string, string[]>>;
    ip?: string;
  },
  source: ClientAddressSource | undefined,
): string | null => {
  if (!source) {
    return req.ip === undefined ? null : requesterKey(req.ip, "ip");
  }
  const values = Object.hasOwn(req.headersDistinct, source.header)
    ? req.headersDistinct[source.header]
    : undefined;
  return values?.length === 1 ? requesterKey(values[0], source.format) : null;
};

/**
 * HMAC-SHA-256 of a requester key under `secret`, in lowercase hex: what is
 * stored and locked on in place of the key, which holds the client's address.
 * Keyed because addresses are few enough to hash in full.
 */
export const requesterDigest = (key: string, secret: KeyObject): string =>
  createHmac("sha256", secret).update(key).digest("hex");
