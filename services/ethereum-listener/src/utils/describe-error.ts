import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  RpcRequestError,
} from "viem";
import { z } from "zod";
import { redactEndpoints } from "./redact-url.js";

const REQUEST_BODY = "Request body: ";

// Block numbers, tags and hashes fit; call data and log filters do not.
const MAX_PARAM_LENGTH = 66;

const requestSchema = z.object({
  method: z.string(),
  params: z.array(z.unknown()).optional(),
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const shortParam = (param: unknown) =>
  typeof param === "boolean" ||
  (typeof param === "string" && param.length <= MAX_PARAM_LENGTH)
    ? String(param)
    : "…";

/** The JSON-RPC method and short params from the request body viem records. */
const requestOf = (error: BaseError) => {
  for (
    let cause: unknown = error;
    cause instanceof BaseError;
    cause = cause.cause
  ) {
    const line = cause.metaMessages?.find((meta) =>
      meta.startsWith(REQUEST_BODY),
    );
    if (line !== undefined) {
      const request = requestSchema.safeParse(
        parseJson(line.slice(REQUEST_BODY.length)),
      );
      return request.success
        ? `${request.data.method}(${(request.data.params ?? []).map(shortParam).join(", ")})`
        : undefined;
    }
  }
  return undefined;
};

/** A custom revert error with its arguments; Error and Panic reasons are in the short message. */
const revertOf = (error: BaseError) => {
  const reverted = error.walk(
    (cause) => cause instanceof ContractFunctionRevertedError,
  );
  if (!(reverted instanceof ContractFunctionRevertedError) || !reverted.data) {
    return undefined;
  }
  const { errorName, args = [] } = reverted.data;
  return errorName === "Error" || errorName === "Panic"
    ? undefined
    : `${errorName}(${args.map(String).join(", ")})`;
};

const httpStatusOf = (error: BaseError) => {
  const failure = error.walk((cause) => cause instanceof HttpRequestError);
  return failure instanceof HttpRequestError && failure.status !== undefined
    ? `HTTP status ${failure.status}`
    : undefined;
};

const rpcCodeOf = (error: BaseError) => {
  const answer = error.walk((cause) => cause instanceof RpcRequestError);
  return answer instanceof RpcRequestError
    ? `JSON-RPC code ${answer.code}`
    : undefined;
};

/**
 * `error` for a log line. A viem error gives its name, short message, HTTP
 * status, JSON-RPC error code, details (the node's own message), any custom
 * revert and the JSON-RPC method with its short params, on one line, but not
 * the request URL or body that its message carries; any other error gives its
 * stack. Either way the endpoint is redacted, as a node can echo it.
 */
export const describeError = (error: unknown): string => {
  if (error instanceof BaseError) {
    return redactEndpoints(
      [
        `${error.name}: ${error.shortMessage}`,
        httpStatusOf(error),
        rpcCodeOf(error),
        error.details,
        revertOf(error),
        requestOf(error),
      ]
        .filter((part) => part !== undefined && part !== "")
        .join(" | ")
        .replace(/\s*\n\s*/g, " "),
    );
  }
  if (error instanceof Error) {
    return redactEndpoints(error.stack ?? `${error.name}: ${error.message}`);
  }
  return redactEndpoints(String(error));
};

/** The first line of `describeError`, for a message that holds one line per error. */
export const summarizeError = (error: unknown): string =>
  describeError(error).split("\n", 1)[0];
