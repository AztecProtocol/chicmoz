export const redactUrlForLogs = (value: string | undefined): string => {
  if (!value) {
    return "not configured";
  }

  return "configured (redacted)";
};

// A scheme and everything after it up to a space or quote, so the path, query
// and any credentials go with the host. file: URLs are the modules of stack
// frames.
const URL_PATTERN =
  /(?<![a-z\d+.-])(?!file:)[a-z][a-z\d+.-]*:\/\/[^\s"'`<>]+/gi;

// An IPv4 address, or a bracketed IPv6 one, with a port.
const ADDRESS_WITH_PORT_PATTERN =
  /(?:\b(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f.]*:[\da-f:.]*\]):\d{1,5}\b/gi;

// Shorter parts ("v1", "rpc", "mainnet", "ethereum", "Bearer") are words any
// error text may hold, and error text is matched on; 9 still covers
// "localhost" and "127.0.0.1".
const MIN_PART_LENGTH = 9;

/** Whether `setRedactedSecrets` can register `value`: shorter ones are not. */
export const isRedactable = (value: string) => value.length >= MIN_PART_LENGTH;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

type EndpointParts = { host: string[]; secret: string[] };

/**
 * The parts of `url`: its host with and without the port, and each hostname
 * label (an IPv6 hostname without brackets); and, raw and decoded, its
 * userinfo, path segments, query values and fragment.
 */
const endpointPartsOf = (url: string): EndpointParts => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { host: [], secret: [url] };
  }
  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  return {
    host: [parsed.host, hostname, ...hostname.split(".")],
    secret: [
      parsed.username,
      parsed.password,
      ...parsed.pathname.split("/"),
      ...parsed.search
        .slice(1)
        .split("&")
        .map((pair) => pair.slice(pair.indexOf("=") + 1)),
      parsed.hash.slice(1),
    ].flatMap((part) => [part, decoded(part)]),
  };
};

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Any of `parts`, longest first, so a longer form goes before one it contains. */
const anyOf = (parts: string[], flags: string) => {
  const unique = [...new Set(parts)]
    .filter((part) => part !== "")
    .sort((a, b) => b.length - a.length);
  return unique.length === 0
    ? undefined
    : new RegExp(unique.map(escapeRegExp).join("|"), flags);
};

/** Any of `parts` as a whole token: with no letter or digit beside it. */
const wholeTokenPattern = (parts: string[], flags: string) => {
  const long = parts.filter((part) => part.length >= MIN_PART_LENGTH);
  const any = anyOf(long, flags);
  return any === undefined
    ? undefined
    : new RegExp(`(?<![A-Za-z\\d])(?:${any.source})(?![A-Za-z\\d])`, flags);
};

const isPattern = (pattern: RegExp | undefined): pattern is RegExp =>
  pattern !== undefined;

let endpointPatterns: RegExp[] = [];
let secretPatterns: RegExp[] = [];

/**
 * Makes `redactEndpoints` replace the parts of these endpoints from now on.
 * Neither they nor the patterns built from them may be logged.
 */
export const setRedactedEndpoints = (urls: (string | undefined)[]) => {
  const parts = urls
    .filter((url): url is string => Boolean(url))
    .map(endpointPartsOf);
  endpointPatterns = [
    // Hostnames are case-insensitive; keys and paths are not.
    wholeTokenPattern(
      parts.flatMap(({ host }) => host),
      "gi",
    ),
    wholeTokenPattern(
      parts.flatMap(({ secret }) => secret),
      "g",
    ),
  ].filter(isPattern);
};

/**
 * Makes `redactEndpoints` replace these values from now on, anywhere in a
 * text: each whole as written, JSON-escaped and URL-encoded, and each of its
 * whitespace-separated parts of at least 9 characters as written only. A value
 * that is not `isRedactable` is skipped. Neither they nor the pattern built
 * from them may be logged.
 */
export const setRedactedSecrets = (values: string[]) => {
  secretPatterns = [
    anyOf(
      values.filter(isRedactable).flatMap((value) => [
        value,
        JSON.stringify(value).slice(1, -1),
        encodeURIComponent(value),
        // A form body or query string, where a space is a plus.
        new URLSearchParams([["", value]]).toString().slice(1),
        ...value.split(/\s+/).filter(isRedactable),
      ]),
      "g",
    ),
  ].filter(isPattern);
};

/**
 * `text` with each match of the patterns replaced by its label, all matched
 * against `text` as it is: matches that overlap become one replacement, from
 * the first start to the last end, labelled by the match that starts first
 * (the longer one on a tie).
 */
const replaceMatches = (
  text: string,
  patterns: (readonly [RegExp, string])[],
): string => {
  const matches = patterns
    .flatMap(([pattern, label]) =>
      [...text.matchAll(pattern)].map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        label,
      })),
    )
    .sort((a, b) => a.start - b.start || b.end - a.end);
  let replaced = "";
  let end = 0;
  for (const match of matches) {
    if (match.start >= end) {
      replaced += text.slice(end, match.start) + match.label;
    }
    end = Math.max(end, match.end);
  }
  return replaced + text.slice(end);
};

/**
 * `text` with every URL replaced by `<url>`, and by `<redacted>` every IP
 * address with a port, every value given to `setRedactedSecrets` in any of its
 * forms, and every whole-token part of an endpoint given to
 * `setRedactedEndpoints` (host, hostname label, userinfo, path segment, query
 * value) of at least 9 characters, so a node that echoes its host or a key
 * without the scheme is covered too. URLs and values are found in the text as
 * it arrived, so a value holding a URL goes whole, and so does a URL holding a
 * value.
 */
export const redactEndpoints = (text: string): string =>
  endpointPatterns
    .reduce(
      (redacted, pattern) => redacted.replace(pattern, "<redacted>"),
      replaceMatches(text, [
        [URL_PATTERN, "<url>"],
        ...secretPatterns.map((pattern) => [pattern, "<redacted>"] as const),
      ]),
    )
    .replace(ADDRESS_WITH_PORT_PATTERN, "<redacted>");
