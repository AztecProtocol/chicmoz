import { type Logger } from "@chicmoz-pkg/logger-server";
import { type ErrorRequestHandler, type Request } from "express";
import { types } from "node:util";
import { ZodError } from "zod";
import { CHICMOZ_ERRORS } from "./errors.js";

type ErrorResponse =
  | { status: number; json: unknown; issues?: ZodError["issues"] }
  | { status: number; text: string };

const toErrorResponse = (err: unknown): ErrorResponse => {
  if ((err as Error).name === "PayloadTooLargeError") {
    return {
      status: 413,
      json: { name: (err as Error).name, message: (err as Error).message },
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
  // Every zod 4 copy's ZodError passes this check, the Aztec SDK's included.
  if (err instanceof ZodError) {
    return {
      status: 400,
      json: { message: "Schema validation error", errors: err.issues },
      issues: err.issues,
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

// An Error made in another realm fails `instanceof Error`.
const isError = (value: unknown): value is Error =>
  value instanceof Error || types.isNativeError(value);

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
const logFault = (logger: Logger, req: Request, err: unknown) => {
  const route = `${req.method} ${req.originalUrl}`;
  try {
    describeFault(logger, route, err);
  } catch {
    logger.error(
      `Error-handler: a fault that cannot be described (for route: ${route})`,
    );
  }
};

const logIssues = (
  logger: Logger,
  req: Request,
  issues: ZodError["issues"],
) => {
  let line: string;
  try {
    line = JSON.stringify(issues);
  } catch (serializationError) {
    // An issue with a bigint bound cannot be stringified; the throw reaches
    // Express's final handler, which answers 500, so it is a fault.
    logFault(logger, req, serializationError);
    throw serializationError;
  }
  logger.info(line);
};

/**
 * Answers a request that ended in an error. Only an answer of 500 or above is
 * logged at error level, with the route, cause and stack; a 4xx is the
 * client's own outcome and is not logged here, apart from schema issues at
 * info.
 */
export const createErrorMiddleware = (logger: Logger): ErrorRequestHandler => {
  // Express recognises an error handler by its four parameters.
  return (err, req, res, _next) => {
    const response = toErrorResponse(err);
    if (response.status >= 500) {
      logFault(logger, req, err);
    }
    if ("text" in response) {
      res.status(response.status).send(response.text);
      return;
    }
    if (response.issues) {
      logIssues(logger, req, response.issues);
    }
    res.status(response.status).json(response.json);
  };
};
