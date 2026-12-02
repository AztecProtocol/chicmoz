const VARIABLE = "ETHEREUM_HTTP_RPC_HEADERS";

const MAX_HEADERS = 8;

// An HTTP token (RFC 9110, section 5.6.2).
const TOKEN = /^[!#$%&'*+.^_`|~\dA-Za-z-]+$/;

// Node's fetch refuses these at dispatch, replaces or drops them; the JSON-RPC
// client sets content-type.
const RESERVED_NAMES = new Set([
  "__proto__",
  "connection",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "sec-fetch-mode",
  "transfer-encoding",
  "upgrade",
]);

// Visible ASCII with inner spaces: fetch trims surrounding whitespace, so the
// value sent would not be the one registered for redaction.
const PRINTABLE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

// The message names the variable and the rule only: never a value, which may
// be a key, nor the parser's error, which quotes its input.
const refuse = (rule: string): never => {
  throw new Error(`${VARIABLE} is refused: ${rule}`);
};

const checkedValue = (value: unknown): string => {
  if (typeof value !== "string") {
    return refuse("every header value must be a string");
  }
  if (value === "") {
    return refuse("a header value is empty");
  }
  if (/[\r\n]/.test(value)) {
    return refuse("a header value holds a CR or LF");
  }
  if (value.trim() !== value) {
    return refuse("a header value starts or ends with whitespace");
  }
  if (!PRINTABLE.test(value)) {
    return refuse(
      "a header value holds a character that is not printable ASCII",
    );
  }
  return value;
};

/**
 * The headers `raw` names, a JSON object of at most 8 header names to string
 * values, as a record without a prototype; undefined when it is unset, empty
 * or `{}`. Throws, naming the rule broken but no value, when a name is not an
 * HTTP token, is one fetch or the client controls, or repeats another but for
 * case, or when a value is not a non-empty printable string without
 * surrounding whitespace.
 */
export const parseRpcHeaders = (
  raw: string | undefined,
): Record<string, string> | undefined => {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse("not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return refuse("not a JSON object of header names to values");
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    return undefined;
  }
  if (entries.length > MAX_HEADERS) {
    return refuse(`more than ${MAX_HEADERS} headers`);
  }
  const names = new Set<string>();
  // No inherited member for a configured name to shadow.
  const headers = Object.create(null) as Record<string, string>;
  for (const [name, value] of entries) {
    const lowerCaseName = name.toLowerCase();
    if (!TOKEN.test(name)) {
      return refuse("a header name is not an HTTP token");
    }
    if (RESERVED_NAMES.has(lowerCaseName)) {
      return refuse(`the ${lowerCaseName} header is not configurable`);
    }
    if (names.has(lowerCaseName)) {
      return refuse("two header names differ only by case");
    }
    names.add(lowerCaseName);
    headers[name] = checkedValue(value);
  }
  return headers;
};
