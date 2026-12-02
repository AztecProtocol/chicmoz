import { HttpRequestError, type Transport } from "viem";
import { redactEndpoints } from "../../utils/redact-url.js";

// viem's request errors give the endpoint a line of its own.
const URL_LINE_PREFIX = "URL: ";
const URL_LINE = /^URL: .*(?:\r?\n|$)/gm;

const redactText = (text: string) =>
  redactEndpoints(text.replace(URL_LINE, ""));

const isPlainObject = (value: object) => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * `value` with the L1 endpoint and header values redacted from its strings. An
 * error is redacted in place and returned, an HttpRequestError without its
 * response headers, which a node can fill with what it was sent. A plain
 * object or array, which may belong to the caller (a request's params), is
 * left as it is and replaced by a redacted copy when any string in it changes.
 * Anything else is returned as it is.
 * `done` maps each object already visited to what replaces it.
 */
const redacted = (value: unknown, done: WeakMap<object, unknown>): unknown => {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (done.has(value)) {
    return done.get(value);
  }
  done.set(value, value);
  if (value instanceof Error) {
    if (value instanceof HttpRequestError) {
      value.headers = undefined;
    }
    redactErrorInPlace(value, done);
    return value;
  }
  if (!(Array.isArray(value) || isPlainObject(value))) {
    return value;
  }
  // Accessors are copied as they are, never called.
  const descriptors = Object.getOwnPropertyDescriptors(value);
  let changed = false;
  for (const descriptor of Object.values(descriptors)) {
    if ("value" in descriptor) {
      const field: unknown = descriptor.value;
      const replacement = redacted(field, done);
      if (replacement !== field) {
        descriptor.value = replacement;
        changed = true;
      }
    }
  }
  if (!changed) {
    return value;
  }
  const copy: unknown = Array.isArray(value)
    ? Object.defineProperties([], descriptors)
    : Object.create(Object.getPrototypeOf(value) as object | null, descriptors);
  done.set(value, copy);
  return copy;
};

/**
 * Redacts an error's own fields in place: its message, viem's shortMessage,
 * details, url and metaMessages (dropping the URL line), its cause, and any
 * other writable data field; of its accessors only the stack is read and set.
 */
const redactErrorInPlace = (error: Error, done: WeakMap<object, unknown>) => {
  const fields = error as unknown as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(error)) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    const isWritableData =
      descriptor !== undefined &&
      "value" in descriptor &&
      descriptor.writable === true;
    const isStackAccessor =
      key === "stack" &&
      descriptor?.get !== undefined &&
      descriptor.set !== undefined;
    if (!isWritableData && !isStackAccessor) {
      continue;
    }
    const field = fields[key];
    const replacement = redacted(
      key === "metaMessages" && Array.isArray(field)
        ? (field as unknown[]).filter(
            (line) =>
              !(typeof line === "string" && line.startsWith(URL_LINE_PREFIX)),
          )
        : field,
      done,
    );
    if (replacement !== field) {
      fields[key] = replacement;
    }
  }
};

/**
 * `transport` whose requests reject with their error redacted in place, so no
 * error from this client, nor one viem builds on it above the transport, can
 * carry the endpoint or a header value to a log, a message or a crash report.
 */
export const withRedactedErrors =
  (transport: Transport): Transport =>
  (parameters) => {
    const built = transport(parameters);
    // The result passes through untouched, whatever the method's type.
    const request = ((args, options) =>
      built.request(args, options).catch((error: unknown) => {
        throw redacted(error, new WeakMap());
      })) as typeof built.request;
    return { ...built, request };
  };
