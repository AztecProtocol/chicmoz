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

// Postgres text and jsonb cannot hold U+0000, as a stored value or as a query
// parameter. jsonb refuses a lone surrogate; in text, UTF-8 encoding puts
// U+FFFD in its place.
const isStorable = (text: string) =>
  text.isWellFormed() && !text.includes("\u0000");

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

type RefusedAt = { path: PropertyKey[]; inKey: boolean };

// One path array serves the whole walk and is copied only into the result. A
// key's issue is placed at its object, so the key's text is not repeated.
const findUnstorable = (
  value: unknown,
  path: PropertyKey[],
): RefusedAt | undefined => {
  if (typeof value === "string") {
    return isStorable(value) ? undefined : { path: [...path], inKey: false };
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      path.push(index);
      const found = findUnstorable(value[index], path);
      path.pop();
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (!isStorable(key)) {
        return { path: [...path], inKey: true };
      }
      path.push(key);
      const found = findUnstorable(item, path);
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
 * when the schema refuses it, or when its output holds U+0000 or a lone
 * surrogate in a string reached through arrays and plain objects, or in a
 * plain object's key. That issue names the path, not the value. Other
 * containers (Map, Set, class instances) are not walked, and input the schema
 * turned into another type, such as a coerced date, is not seen.
 */
export const parseRequest = <Schema extends ZodType>(
  schema: Schema,
  req: unknown,
): z.output<Schema> => {
  const result = schema.safeParse(req);
  if (!result.success) {
    throw new RequestValidationError(result.error);
  }
  const refused = findUnstorable(result.data, []);
  if (refused) {
    throw new RequestValidationError(
      new ZodError([
        {
          code: "custom",
          path: refused.path,
          message: refused.inKey
            ? "Invalid key: must not contain U+0000 or a lone surrogate"
            : "Invalid string: must not contain U+0000 or a lone surrogate",
        },
      ]),
    );
  }
  return result.data;
};
