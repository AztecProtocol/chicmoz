import { AztecNode, createAztecNodeClient } from "@aztec-labs/aztec.js/node";
import {
  type JsonRpcFetch,
  defaultFetch,
} from "@aztec-labs/foundation/json-rpc/client";
import { AZTEC_RPC_URLS } from "../../../environment.js";
import { onL2RpcNodeError } from "../../../events/emitted/index.js";
import { logger } from "../../../logger.js";
import { redactError, redactUrls } from "./redact-urls.js";

export interface RpcNode {
  name: string;
  url: string;
  instance: AztecNode;
}

let allNodes: RpcNode[] = [];
let onlinePool: RpcNode[] = [];
let offlinePool: RpcNode[] = [];
let currentNodeIndex = 0;

type JsonRpcBody = {
  method?: unknown;
  [key: string]: unknown;
};

type JsonRpcResponse = {
  error?: {
    code?: number;
    message?: string;
  };
};

const isSingleMethodNotFound = (response: unknown) => {
  const jsonRpcResponse = response as JsonRpcResponse;
  return (
    jsonRpcResponse.error?.code === -32601 ||
    jsonRpcResponse.error?.message?.includes("Method not found") === true
  );
};

const isMethodNotFound = (response: unknown) => {
  if (Array.isArray(response)) {
    return response.some((item) => isSingleMethodNotFound(item));
  }

  return isSingleMethodNotFound(response);
};

const rewriteAztecNamespaceToNode = (
  body: unknown,
): JsonRpcBody | JsonRpcBody[] | undefined => {
  const rewriteSingleRequest = (request: unknown): JsonRpcBody | undefined => {
    const jsonRpcRequest = request as JsonRpcBody;
    if (
      typeof jsonRpcRequest.method !== "string" ||
      !jsonRpcRequest.method.startsWith("aztec_")
    ) {
      return undefined;
    }
    return {
      ...jsonRpcRequest,
      method: jsonRpcRequest.method.replace(/^aztec_/, "node_"),
    };
  };

  if (Array.isArray(body)) {
    const rewrittenRequests = body.map((request) =>
      rewriteSingleRequest(request),
    );
    if (
      rewrittenRequests.some(
        (request): request is undefined => request === undefined,
      )
    ) {
      return undefined;
    }
    return rewrittenRequests as JsonRpcBody[];
  }

  return rewriteSingleRequest(body);
};

export const withV5NodeNamespaceFallback =
  (send: JsonRpcFetch): JsonRpcFetch =>
  async (host, body, extraHeaders, noRetry) => {
    const response = await send(host, body, extraHeaders, noRetry);
    if (!isMethodNotFound(response.response)) {
      return response;
    }

    const rewrittenBody = rewriteAztecNamespaceToNode(body);
    if (!rewrittenBody) {
      return response;
    }

    logger.warn(
      "Aztec RPC node rejected aztec_* namespace; retrying request with node_* namespace",
    );
    return await send(host, rewrittenBody, extraHeaders, noRetry);
  };

/**
 * `send`, with the URLs in each error it throws redacted. The SDK's fetch names
 * the node's URL in its errors, Node's fetch names a URL with userinfo, and the
 * SDK client logs a failed fetch's error before any caller sees it. The offline
 * markers callNodeFunction looks for name no URL.
 */
export const withRedactedErrors =
  (send: JsonRpcFetch): JsonRpcFetch =>
  async (host, body, extraHeaders, noRetry) => {
    try {
      return await send(host, body, extraHeaders, noRetry);
    } catch (e) {
      throw redactError(e);
    }
  };

/** The JSON-RPC client the pool keeps for the node at `url`. */
export const nodeClient = (url: string): AztecNode =>
  createAztecNodeClient(url, {
    fetch: withRedactedErrors(withV5NodeNamespaceFallback(defaultFetch)),
  });

const resetPools = () => {
  logger.info(
    `⚠️ ⚠️ ⚠️  Resetting node pools (online: ${onlinePool.length}, offline: ${offlinePool.length})`,
  );
  onlinePool = allNodes.map((node) => node);
  offlinePool = [];
  currentNodeIndex = 0;
};

export const getAmountOfOnlineNodes = () => {
  return onlinePool.length;
};

export const initPool = () => {
  allNodes = AZTEC_RPC_URLS.map((node) => {
    return {
      name: node.name,
      url: node.url,
      instance: nodeClient(node.url),
    };
  });
  resetPools();
  setInterval(
    () => {
      resetPools();
    },
    60 * 60 * 1000,
  );
};

// Function to get the next AztecNode
export const getRpcNode = (): RpcNode => {
  if (onlinePool.length === 0) {
    throw new Error(
      "Node pool is empty. Ensure that initPool() has been called and the pool is properly initialized.",
    );
  }
  const node = onlinePool[currentNodeIndex];
  currentNodeIndex = (currentNodeIndex + 1) % onlinePool.length;
  return node;
};

export const getNodeUrls = (): string[] => {
  return onlinePool.map((node) => node.url);
};

export const getOnlineRpcNodes = (): RpcNode[] => [...onlinePool];

export const checkValidatorStats = async () => {
  for (const node of onlinePool) {
    try {
      const stats = await node.instance.getValidatorsStats();
      logger.info(
        `Validator stats from node ${node.name}: ${JSON.stringify(stats, null, 2)}`,
      );
      return;
    } catch (e) {
      logger.warn(
        `Node ${node.name} failed to fetch validator stats: ${(e as Error).message}`,
      );
    }
  }
  logger.warn("No nodes in the pool were able to provide validator stats.");
};

// A cause can be a node's own JSON-RPC error, remote text of any size that no
// redaction saw, so it is bounded before the URL pattern runs on it.
const CAUSE_READ_LIMIT = 8_000;
const CAUSE_LOG_LIMIT = 2_000;

const loggedCause = (cause: unknown) => {
  const text = String(JSON.stringify(cause));
  const redacted = redactUrls(text.slice(0, CAUSE_READ_LIMIT));
  return text.length > CAUSE_READ_LIMIT || redacted.length > CAUSE_LOG_LIMIT
    ? `${redacted.slice(0, CAUSE_LOG_LIMIT)}…[cut]`
    : redacted;
};

export const setNodeOffline = <K extends keyof AztecNode>(
  node: RpcNode,
  fnName: K,
  e: unknown,
  args?: Parameters<AztecNode[K]>,
) => {
  const nodeAlreadyOffline = offlinePool.find(
    (n) => n.name === node.name && n.url === node.url,
  );
  if (!nodeAlreadyOffline) {
    offlinePool.push(node);
  }
  logger.warn(
    `⚠️ ⚠️ ⚠️  Node ${node.name} failed to call ${fnName} with args: ${JSON.stringify(args)}. ${
      (e as Error).cause ? `Cause: ${loggedCause((e as Error).cause)}` : ""
    } ${
      nodeAlreadyOffline
        ? "is already marked as offline."
        : "marking it as offline."
    }`,
  );
  onL2RpcNodeError(
    {
      name: (e as Error).name ?? "UnknownName",
      message: (e as Error).message ?? "UnknownMessage",
      cause: JSON.stringify((e as Error).cause) ?? "UnknownCause",
      stack: (e as Error).stack ?? "UnknownStack",
      // The failed call, not the error: an error object can hold anything.
      data: { fnName, args },
      rpcNodeName: node.name,
    },
    node.url,
  );
  onlinePool = onlinePool.filter(
    (n) => n.name !== node.name || n.url !== node.url,
  );
  currentNodeIndex = 0;
  if (onlinePool.length === 0) {
    logger.error("All nodes in the pool are offline. Resetting pools.");
    resetPools();
  }
};

export const getAllRpcNodes = (): RpcNode[] => {
  return allNodes;
};
