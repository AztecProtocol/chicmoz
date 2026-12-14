import { type ZodError, type ZodType, type z } from "zod";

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

/** Parses a request with its route's schema; throws `RequestValidationError` when the schema refuses it. */
export const parseRequest = <Schema extends ZodType>(
  schema: Schema,
  req: unknown,
): z.output<Schema> => {
  const result = schema.safeParse(req);
  if (!result.success) {
    throw new RequestValidationError(result.error);
  }
  return result.data;
};
