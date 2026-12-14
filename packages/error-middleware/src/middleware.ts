import { type Logger } from "@chicmoz-pkg/logger-server";
import { type ErrorRequestHandler, type Request } from "express";
import { types } from "node:util";
import { type ZodError } from "zod";
import { CHICMOZ_ERRORS } from "./errors.js";
import { RequestValidationError } from "./request-validation.js";

type ErrorResponse =
  | { status: number; json: unknown; issuesJson?: string }
  | { status: number; text: string };

// A bigint, such as the bound in a bigint schema's `too_small` issue, has no
// JSON form; the answer and the log line both carry its decimal string.
const issuesToJson = (issues: ZodError["issues"]): string =>
  JSON.stringify(issues, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );

// An Error made in another realm fails `instanceof Error`.
const isError = (value: unknown): value is Error =>
  value instanceof Error || types.isNativeError(value);

// The refusals body-parser and raw-body raise, by the `type` and status they
// set on the error. The messages are fixed: theirs can quote the body or a
// request header.
const BODY_PARSER_REFUSALS = new Map([
  [
    "entity.parse.failed",
    { status: 400, message: "Request body could not be parsed" },
  ],
  [
    "charset.unsupported",
    { status: 415, message: "Unsupported request body charset" },
  ],
  [
    "encoding.unsupported",
    { status: 415, message: "Unsupported request body content encoding" },
  ],
  [
    "querystring.parse.rangeError",
    { status: 400, message: "Request body is nested too deeply" },
  ],
  [
    "request.size.invalid",
    { status: 400, message: "Request body could not be read" },
  ],
  [
    "request.aborted",
    { status: 400, message: "Request body could not be read" },
  ],
]);

const bodyParserRefusal = (err: unknown) => {
  if (!isError(err)) {
    return undefined;
  }
  const { type, status } = err as { type?: unknown; status?: unknown };
  const refusal =
    typeof type === "string" ? BODY_PARSER_REFUSALS.get(type) : undefined;
  return refusal?.status === status ? refusal : undefined;
};

const toErrorResponse = (err: unknown): ErrorResponse => {
  if ((err as Error).name === "PayloadTooLargeError") {
    return {
      status: 413,
      json: { name: (err as Error).name, message: (err as Error).message },
    };
  }
  const refusal = bodyParserRefusal(err);
  if (refusal) {
    return { status: refusal.status, json: { message: refusal.message } };
  }
  // Express raises a URIError with status 400 when a path parameter cannot be
  // decoded; the one decodeURIComponent throws has no status and stays a 500.
  if (err instanceof URIError && (err as { status?: unknown }).status === 400) {
    return {
      status: 400,
      json: {
        message: "Request path parameter is not valid percent-encoded UTF-8",
      },
    };
  }
  if (
    err instanceof Error &&
    err.message === "CACHE_ERROR: latest height not found"
  ) {
    return {
      status: 500,
      text: "Aztec indexer has not been able to index any blocks from chain yet",
    };
  }
  if (
    err instanceof Error &&
    err.message.startsWith("CACHE_ERROR") &&
    err.message.endsWith("not found")
  ) {
    return { status: 404, json: undefined };
  }
  for (const ChicmozError of CHICMOZ_ERRORS) {
    if (err instanceof ChicmozError && err.code < 500) {
      return { status: err.code, json: { message: err.message } };
    }
  }
  // Only a route's request parse marks its refusal; a bare ZodError is the
  // server's own data failing its schema and stays a 500.
  if (err instanceof RequestValidationError) {
    const issuesJson = issuesToJson(err.issues);
    return {
      status: 400,
      json: {
        message: "Schema validation error",
        errors: JSON.parse(issuesJson) as unknown,
      },
      issuesJson,
    };
  }
  for (const ChicmozError of CHICMOZ_ERRORS) {
    if (err instanceof ChicmozError) {
      return { status: err.code, json: { message: err.message } };
    }
  }
  return { status: 500, json: { message: "An internal error occurred" } };
};

const render = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "<unserializable>";
  }
};

const describeFault = (logger: Logger, route: string, err: unknown) => {
  if (!isError(err)) {
    logger.error(
      `Error-handler: non-error thrown: ${render(err)} (for route: ${route})`,
    );
    return;
  }
  logger.error(
    `Error-handler: name: ${err.name}, message: ${err.message} (for route: ${route})`,
  );
  if (isError(err.cause)) {
    logger.error(
      `Error-handler: cause name: ${err.cause.name}, message: ${err.cause.message}`,
    );
    if (err.cause.stack) {
      logger.error(`Error-handler: cause stack: ${err.cause.stack}`);
    }
  } else if (err.cause !== undefined) {
    logger.error(`Error-handler: cause: ${render(err.cause)}`);
  }
  if (err.stack) {
    logger.error(`Error-handler: stack: ${err.stack}`);
  } else {
    logger.error(err);
  }
};

// Runs before the answer is sent: a throw here would replace that answer
// with Express's own, so a fault whose fields cannot be read is still logged.
const logFault = (
  logger: Logger,
  req: Request,
  err: unknown,
  urlForLog: (url: string) => string,
) => {
  let url: string;
  try {
    url = urlForLog(req.originalUrl);
  } catch {
    // Never the raw URL: the rewrite exists to keep something out of it.
    url = "<URL not shown>";
  }
  const route = `${req.method} ${url}`;
  try {
    describeFault(logger, route, err);
  } catch {
    logger.error(
      `Error-handler: a fault that cannot be described (for route: ${route})`,
    );
  }
};

/**
 * Answers a request that ended in an error. Only an answer of 500 or above is
 * logged at error level, with the route, cause and stack; a 4xx is the
 * client's own outcome and is not logged here, apart from a request's schema
 * issues at info. `urlForLog` rewrites the request URL in those lines, for a path that
 * carries a credential; if it throws, the lines leave the URL out.
 */
export const createErrorMiddleware = (
  logger: Logger,
  {
    urlForLog = (url: string) => url,
  }: { urlForLog?: (url: string) => string } = {},
): ErrorRequestHandler => {
  // Express recognises an error handler by its four parameters.
  return (err, req, res, _next) => {
    const response = toErrorResponse(err);
    if (response.status >= 500) {
      logFault(logger, req, err, urlForLog);
    }
    if ("text" in response) {
      res.status(response.status).send(response.text);
      return;
    }
    if (response.issuesJson !== undefined) {
      logger.info(response.issuesJson);
    }
    res.status(response.status).json(response.json);
  };
};
