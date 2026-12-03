import {
  type EIP1193RequestFn,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  type Transport,
  createTransport,
} from "viem";
import { getHttpRpcClient } from "viem/utils";

/** Every attempt of an L1 request ends within this, its body included. */
export const L1_REQUEST_DEADLINE_MS = 10_000;
const RETRY_COUNT = 3;
const RETRY_DELAY_MS = 150;

type RpcAnswer = {
  error?: { code: number; message: string; data?: unknown };
  result?: unknown;
};

/**
 * viem's HTTP transport without batching, bounded where viem's is not: each
 * attempt is aborted at L1_REQUEST_DEADLINE_MS, body included (viem's own
 * timeout ends at the response headers), and an HTTP error loses its headers,
 * so a Retry-After cannot stretch viem's pauses between attempts. A call ends
 * within 4 attempts and pauses of 150, 300 and 600 ms. A redirect fails the
 * attempt: followed, it would carry the request and its headers to an origin
 * other than the URL's.
 */
export const httpWithDeadline =
  (url: string, fetchOptions?: Omit<RequestInit, "body">): Transport =>
  () => {
    const rpcClient = getHttpRpcClient(url, {
      fetchOptions: { ...fetchOptions, redirect: "error" },
      timeout: 0,
    });
    const request = async ({
      method,
      params,
    }: {
      method: string;
      params?: unknown;
    }): Promise<unknown> => {
      const body = { method, params };
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), L1_REQUEST_DEADLINE_MS);
      try {
        const { error, result } = (await rpcClient.request({
          body,
          fetchOptions: { signal: deadline.signal },
        })) as RpcAnswer;
        if (error) {
          throw new RpcRequestError({ body, error, url });
        }
        return result;
      } catch (error) {
        if (deadline.signal.aborted) {
          throw new TimeoutError({ body, url });
        }
        if (error instanceof HttpRequestError) {
          error.headers = undefined;
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    return createTransport(
      {
        key: "http",
        name: "HTTP JSON-RPC",
        type: "http",
        retryCount: RETRY_COUNT,
        retryDelay: RETRY_DELAY_MS,
        timeout: L1_REQUEST_DEADLINE_MS,
        request: request as EIP1193RequestFn,
      },
      { fetchOptions, url },
    );
  };
