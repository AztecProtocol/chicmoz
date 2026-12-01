import { type Transport } from "viem";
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
 * Redacts the L1 endpoint in place from every string of `value` and of what it
 * holds, through errors, arrays and plain objects: an error's message and
 * stack, viem's shortMessage, details, metaMessages and url, every cause, and
 * the node's own answer. Classes and all other fields are kept.
 */
const redactInPlace = (value: unknown, seen: WeakSet<object>) => {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (
    !(value instanceof Error || Array.isArray(value) || isPlainObject(value))
  ) {
    return;
  }
  const fields = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    // An error's stack is an accessor pair; other accessors are left alone.
    const assignable =
      descriptor !== undefined &&
      (descriptor.writable === true ||
        (descriptor.get !== undefined && descriptor.set !== undefined));
    if (!assignable) {
      continue;
    }
    const field = fields[key];
    if (typeof field === "string") {
      fields[key] = redactText(field);
    } else if (key === "metaMessages" && Array.isArray(field)) {
      fields[key] = (field as unknown[])
        .filter(
          (line) =>
            !(typeof line === "string" && line.startsWith(URL_LINE_PREFIX)),
        )
        .map((line) => (typeof line === "string" ? redactText(line) : line));
    } else {
      redactInPlace(field, seen);
    }
  }
};

/**
 * `transport` whose requests reject with their error redacted in place, so no
 * error from this client, nor one viem builds on it above the transport, can
 * carry the endpoint to a log, a message or a crash report.
 */
export const withRedactedErrors =
  (transport: Transport): Transport =>
  (parameters) => {
    const built = transport(parameters);
    // The result passes through untouched, whatever the method's type.
    const request = ((args, options) =>
      built.request(args, options).catch((error: unknown) => {
        redactInPlace(error, new WeakSet());
        throw error;
      })) as typeof built.request;
    return { ...built, request };
  };
