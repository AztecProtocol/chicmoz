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

// Shorter parts ("v1", "rpc", "mainnet", "ethereum") are words any error text
// may hold; 9 still covers "localhost" and "127.0.0.1".
const MIN_ENDPOINT_PART_LENGTH = 9;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/** The host, userinfo, path segments, query values and fragment of `url`, raw and decoded. */
const endpointPartsOf = (url: string): string[] => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [url];
  }
  return [
    parsed.host,
    parsed.hostname,
    parsed.username,
    parsed.password,
    ...parsed.pathname.split("/"),
    ...parsed.search
      .slice(1)
      .split("&")
      .map((pair) => pair.slice(pair.indexOf("=") + 1)),
    parsed.hash.slice(1),
  ].flatMap((part) => [part, decoded(part)]);
};

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let endpointPartsPattern: RegExp | undefined;

/**
 * Makes `redactEndpoints` replace the parts of these endpoints from now on.
 * Neither they nor the pattern built from them may be logged.
 */
export const setRedactedEndpoints = (urls: (string | undefined)[]) => {
  // Longest first, so a host with its port goes before the host alone.
  const parts = [
    ...new Set(
      urls
        .filter((url): url is string => Boolean(url))
        .flatMap(endpointPartsOf)
        .filter((part) => part.length >= MIN_ENDPOINT_PART_LENGTH),
    ),
  ].sort((a, b) => b.length - a.length);
  endpointPartsPattern =
    parts.length === 0
      ? undefined
      : new RegExp(parts.map(escapeRegExp).join("|"), "gi");
};

/**
 * `text` with every URL replaced by `<url>`, and every part of an endpoint
 * given to `setRedactedEndpoints` (host, userinfo, path segment, query value)
 * of at least 9 characters and every IP address with a port by `<redacted>`,
 * so a node that echoes its host or a key without the scheme is covered too.
 */
export const redactEndpoints = (text: string): string => {
  const withoutUrls = text.replace(URL_PATTERN, "<url>");
  const withoutParts = endpointPartsPattern
    ? withoutUrls.replace(endpointPartsPattern, "<redacted>")
    : withoutUrls;
  return withoutParts.replace(ADDRESS_WITH_PORT_PATTERN, "<redacted>");
};
