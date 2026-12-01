import { AZTEC_RPC_URLS } from "../../../environment.js";

// A node's URL can carry a key in its userinfo, path or query. The last
// character class keeps a trailing colon or period out of the match. Node
// prints an ES module's stack frames as file URLs, which name no node.
const URL_PATTERN =
  /\b(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*[^\s"'<>.,:;)]/gi;

// Below this, a path segment or query value is redacted only as part of its
// URL, so a segment like `v1` does not blank every line.
const MIN_PART = 8;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

// The pattern stops at an apostrophe, which a path can hold, and an error can
// name any one part of a URL alone.
const partsOf = (configured: string) => {
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return [configured];
  }
  const { href, host, hostname, pathname, search, username, password } = url;
  const pieces = [
    ...pathname.split("/"),
    ...search
      .slice(1)
      .split("&")
      .map((p) => p.slice(p.indexOf("=") + 1)),
    ...url.searchParams.values(),
  ]
    .flatMap((p) => [p, decoded(p)])
    .filter((p) => p.length >= MIN_PART);
  return [
    configured,
    href,
    host,
    hostname,
    pathname.length > 1 ? pathname : "",
    search,
    username,
    decoded(username),
    password,
    decoded(password),
    ...pieces,
  ];
};

/**
 * Replaces with `<url>` each part of the `configured` URLs, longest first,
 * then any other URL but a file URL.
 */
export const urlRedactor = (configured: string[]) => {
  const parts = [...new Set(configured.flatMap(partsOf))]
    .filter((p) => p.length > 0)
    .sort((a, b) => b.length - a.length);
  // Case-sensitive, so a host such as `gateway` leaves the offline marker
  // `Bad Gateway` whole. An error names a part as configured or as `URL`
  // normalized it, and `parts` holds both.
  const exact =
    parts.length === 0
      ? undefined
      : new RegExp(
          parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
          "g",
        );
  return (text: string) =>
    (exact === undefined ? text : text.replace(exact, "<url>")).replace(
      URL_PATTERN,
      "<url>",
    );
};

/** `text` with the node pool's URLs and any other URL but a file URL redacted. */
export const redactUrls = urlRedactor(AZTEC_RPC_URLS.map(({ url }) => url));

// A link that closes a cycle, or one more than MAX_DEPTH links below the
// thrown value, becomes DROPPED, so that a redacted error has no cycle and no
// path to a value that was not redacted.
const MAX_DEPTH = 6;
const DROPPED = "<dropped: cyclic or too deep>";

// Keyed by a Map, as a field named `__proto__` would set an object's prototype.
type Fields = Map<string, unknown>;

// Non-enumerable unless told, as on an error the runtime builds.
const field = (value: unknown, enumerable = false): PropertyDescriptor => ({
  value,
  writable: true,
  configurable: true,
  enumerable,
});

// An Error, from this realm or another, or an object shaped like one, such as
// the JSON-RPC error the SDK's client puts in a cause.
const isErrorLike = (value: unknown): value is object =>
  value instanceof Error ||
  (typeof value === "object" &&
    value !== null &&
    (typeof Reflect.get(value, "message") === "string" ||
      typeof Reflect.get(value, "stack") === "string"));

// An array or a plain object, such as the `socket` an undici error holds.
const isData = (value: unknown): value is object => {
  if (Array.isArray(value)) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isPrimitive = (value: unknown) =>
  value === null || (typeof value !== "object" && typeof value !== "function");

// `message` on the DOMException that fetch rejects with on an abort or a
// timeout is a getter without a setter, which an assignment throws on, so a
// field the value does not hold itself is defined on it instead.
const write = (target: object, key: string, value: unknown): boolean => {
  try {
    if (Object.is(Reflect.get(target, key), value)) {
      return true;
    }
    if (!(Object.hasOwn(target, key) && Reflect.set(target, key, value))) {
      const own = Object.getOwnPropertyDescriptor(target, key);
      Reflect.defineProperty(target, key, field(value, own?.enumerable));
    }
    return Object.is(Reflect.get(target, key), value);
  } catch {
    return false;
  }
};

// Non-enumerable on a copy, as on an error the runtime builds.
const HIDDEN = new Set(["name", "stack", "cause", "errors"]);

// A copy with `fields`; of the other fields, it keeps those that hold a
// primitive, a redacted error-like value or redacted data.
const copyOf = (fields: Fields): Error => {
  const message = fields.get("message");
  // Without a stack of the original's, the copy has none, not its own.
  const descriptors: [string, PropertyDescriptor][] = [
    ["stack", field(undefined)],
  ];
  for (const [key, value] of fields) {
    if (HIDDEN.has(key)) {
      descriptors.push([key, field(value)]);
    } else if (
      key !== "message" &&
      (isPrimitive(value) || isErrorLike(value) || isData(value))
    ) {
      descriptors.push([key, field(value, true)]);
    }
  }
  return Object.defineProperties(
    new Error(typeof message === "string" ? message : ""),
    Object.fromEntries(descriptors),
  );
};

const writeAll = (e: object, fields: Fields) =>
  [...fields].every(([key, value]) => write(e, key, value));

// Data may be state shared with other code, so it is never written: a copy
// stands in for it when a string in it changes, and otherwise it stays.
const redactData = (data: object, depth: number, path: Set<object>) => {
  path.add(data);
  const redacted: object = Array.isArray(data)
    ? data.map((value: unknown) => redactLink(value, depth + 1, path))
    : Object.fromEntries(
        Object.keys(data).map((key) => [
          key,
          redactLink(Reflect.get(data, key), depth + 1, path),
        ]),
      );
  path.delete(data);
  const same = Object.keys(redacted).every((key) =>
    Object.is(Reflect.get(redacted, key), Reflect.get(data, key)),
  );
  return same ? data : redacted;
};

const redactLink = (value: unknown, depth: number, path: Set<object>) => {
  if (typeof value === "string") {
    return redactUrls(value);
  }
  const errorLike = isErrorLike(value);
  if (!errorLike && !isData(value)) {
    return value;
  }
  if (depth > MAX_DEPTH || path.has(value)) {
    return DROPPED;
  }
  if (!errorLike) {
    return redactData(value, depth, path);
  }
  const fields = redactFields(value, depth, path);
  return writeAll(value, fields) ? value : copyOf(fields);
};

// The fields of `e` to redact, each redacted, the values they link to before
// `e` itself, so that no link is rewritten after it is copied.
const redactFields = (e: object, depth: number, path: Set<object>): Fields => {
  path.add(e);
  const fields: Fields = new Map();
  const keys = [
    "name",
    "message",
    "stack",
    "cause",
    "errors",
    ...Object.keys(e),
  ];
  for (const key of new Set(keys)) {
    const value: unknown = Reflect.get(e, key);
    if (value !== undefined) {
      fields.set(key, redactLink(value, depth + 1, path));
    }
  }
  path.delete(e);
  return fields;
};

const nameOf = (value: unknown) => {
  try {
    const name: unknown = (value as { name?: unknown }).name;
    return typeof name === "string" ? redactUrls(name) : undefined;
  } catch {
    return undefined;
  }
};

// Holds nothing of `e` but its name, so it holds nothing redaction missed, and
// of `failure`, what the redaction threw, only its name.
const unredactable = (e: unknown, failure: unknown): Error => {
  const error = new Error(
    `The error was dropped: redacting it failed (${nameOf(failure) ?? "unknown"})`,
  );
  const name = nameOf(e);
  if (name !== undefined) {
    Object.defineProperty(error, "name", field(name));
  }
  return error;
};

/**
 * `e` with the URLs redacted in its name, message, stack and own enumerable
 * fields, and in the error-like values and the data (arrays, plain objects)
 * that those, `cause` and `errors` link to. An Error is redacted in place, so
 * that its class stays, unless a field cannot be written, as on a frozen one:
 * then a copy that keeps its name and its primitive fields stands in for it.
 * Data is never written: a redacted copy stands in for it. Anything else
 * thrown becomes an Error. Never throws: a value that throws as it is read or
 * written yields an Error that says redaction failed.
 */
export const redactError = (e: unknown): Error => {
  try {
    if (!isErrorLike(e)) {
      return new Error(redactUrls(String(e)));
    }
    const fields = redactFields(e, 0, new Set());
    return e instanceof Error && writeAll(e, fields) ? e : copyOf(fields);
  } catch (failure) {
    return unredactable(e, failure);
  }
};
