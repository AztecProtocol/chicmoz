import { ZodError, type ZodType, type z } from "zod";

/**
 * A request its route's schema refuses: the error middleware answers it 400
 * with the schema's issues. Any other `ZodError` is the server's own data
 * failing its schema and is answered 500.
 */
export class RequestValidationError extends Error {
  readonly issues: ZodError["issues"];

  constructor(error: ZodError) {
    super("Schema validation error", { cause: error });
    this.name = "RequestValidationError";
    this.issues = error.issues;
  }
}

const NUL = "\u0000";

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

type NulAt = { path: PropertyKey[]; inKey: boolean };

// One path array serves the whole walk and is copied only into the result. A
// key's issue is placed at its object, so the key's text is not repeated.
const findNul = (value: unknown, path: PropertyKey[]): NulAt | undefined => {
  if (typeof value === "string") {
    return value.includes(NUL) ? { path: [...path], inKey: false } : undefined;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      path.push(index);
      const found = findNul(value[index], path);
      path.pop();
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key.includes(NUL)) {
        return { path: [...path], inKey: true };
      }
      path.push(key);
      const found = findNul(item, path);
      path.pop();
      if (found) {
        return found;
      }
    }
  }
  return undefined;
};

/**
 * Parses a request with its route's schema; throws `RequestValidationError`
 * when the schema refuses it, or when a string or object key in what it
 * parsed holds U+0000, which Postgres text and jsonb cannot hold, as a stored
 * value or as a query parameter. That issue names the path, not the value.
 */
export const parseRequest = <Schema extends ZodType>(
  schema: Schema,
  req: unknown,
): z.output<Schema> => {
  const result = schema.safeParse(req);
  if (!result.success) {
    throw new RequestValidationError(result.error);
  }
  const nul = findNul(result.data, []);
  if (nul) {
    throw new RequestValidationError(
      new ZodError([
        {
          code: "custom",
          path: nul.path,
          message: nul.inKey
            ? "Invalid key: must not contain U+0000"
            : "Invalid string: must not contain U+0000",
        },
      ]),
    );
  }
  return result.data;
};
