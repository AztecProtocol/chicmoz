import { parseRequest } from "@chicmoz-pkg/error-middleware";
import { PUBLIC_CALL_REQUESTS_PAGING } from "@chicmoz-pkg/types";
import asyncHandler from "express-async-handler";
import { OpenAPIObject } from "openapi3-ts/oas31";
import { type PublicCallRequestsFilter } from "../../../database/controllers/l2Public-call/index.js";
import { controllers as db } from "../../../database/index.js";
import {
  getPublicCallRequestsSchema,
  getPublicCallRequestsSummarySchema,
  getTxEffectsByTxHashSchema,
} from "../paths_and_validation.js";
import { dbWrapper } from "./utils/index.js";

const publicCallRequestSchema = {
  type: "object",
  properties: {
    txHash: { type: "string" },
    msgSender: { type: "string" },
    contractAddress: { type: "string" },
    isStaticCall: { type: "boolean" },
    calldataHash: { type: "string" },
    callType: {
      type: "string",
      enum: ["non_revertible", "revertible", "teardown"],
    },
    functionSelector: { type: "string", nullable: true },
    contractName: { type: "string", nullable: true },
    functionName: { type: "string", nullable: true },
    timestamp: { type: "number", nullable: true },
  },
};

export const openapi_GET_PUBLIC_CALL_REQUESTS_BY_TX_HASH: OpenAPIObject["paths"] =
  {
    "/l2/public-call-requests/{txHash}": {
      get: {
        tags: ["L2", "pending-txs", "public-call-requests"],
        summary: "Get public call requests by tx hash",
        parameters: [
          {
            name: "txHash",
            in: "path",
            required: true,
            schema: {
              type: "string",
              pattern: "^0x[a-fA-F0-9]+$",
            },
          },
        ],
        responses: {
          200: {
            description: "Public call requests for the transaction",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: publicCallRequestSchema,
                },
              },
            },
          },
        },
      },
    },
  };

export const GET_PUBLIC_CALL_REQUESTS_BY_TX_HASH = asyncHandler(
  async (req, res) => {
    const { txEffectHash } = parseRequest(
      getTxEffectsByTxHashSchema,
      req,
    ).params;
    const publicCallRequests = await dbWrapper.getLatest(
      ["l2", "txs", txEffectHash, "public-call-requests"],
      () => db.l2PublicCall.getPublicCallRequestsByTxHash(txEffectHash),
    );
    res.status(200).json(JSON.parse(publicCallRequests));
  },
);

const addressParameter = (name: string) => ({
  name,
  in: "query" as const,
  required: false,
  schema: {
    type: "string" as const,
    pattern: "^0x[a-fA-F0-9]{64}$",
  },
});

export const openapi_GET_PUBLIC_CALL_REQUESTS: OpenAPIObject["paths"] = {
  "/l2/public-call-requests": {
    get: {
      tags: ["L2", "public-call-requests"],
      summary:
        "Get one page of the public call requests to a contract (contractAddress) or from a sender (senderAddress)",
      description: `Calls of pending txs come first, then the newest tx first; tx hash and calldata hash break ties, so the order is total. Each page is computed and cached on its own, so a page can be a cached answer up to ${dbWrapper.LATEST_ANSWER_TTL_SECONDS} seconds old. Consecutive pages neither repeat nor skip a call only while the matching calls and their order stay the same between the moments the two pages were computed, which need not be when they were requested. A call added or removed between those moments shifts the later page by one place, and so does a pending tx's call whose tx is mined in between, since it moves from the top to its tx's place. Without limit and offset this returns the first 20 calls, not all of them. The hex digits of the address match in any letter case; the prefix is a lowercase 0x.`,
      parameters: [
        addressParameter("contractAddress"),
        addressParameter("senderAddress"),
        {
          name: "limit",
          in: "query",
          required: false,
          schema: {
            type: "integer",
            minimum: 1,
            maximum: PUBLIC_CALL_REQUESTS_PAGING.maxLimit,
            default: PUBLIC_CALL_REQUESTS_PAGING.defaultLimit,
          },
        },
        {
          name: "offset",
          in: "query",
          required: false,
          schema: {
            type: "integer",
            minimum: 0,
            maximum: PUBLIC_CALL_REQUESTS_PAGING.maxOffset,
            default: 0,
          },
        },
      ],
      responses: {
        200: {
          description:
            "One page of the public call requests matching the filter",
          content: {
            "application/json": {
              schema: {
                type: "array",
                items: publicCallRequestSchema,
              },
            },
          },
        },
        400: {
          description:
            "Bad request: exactly one of contractAddress or senderAddress, each a 32-byte hex address, and limit and offset as decimal integers within their bounds",
        },
      },
    },
  },
};

type AddressQuery = { contractAddress?: string; senderAddress?: string };

const filterOf = ({
  contractAddress,
  senderAddress,
}: AddressQuery): PublicCallRequestsFilter | { error: string } => {
  if (contractAddress && senderAddress) {
    return {
      error: "Provide either contractAddress or senderAddress, not both",
    };
  }
  if (contractAddress) {
    return { by: "contract", address: contractAddress };
  }
  if (senderAddress) {
    return { by: "sender", address: senderAddress };
  }
  return { error: "Provide either contractAddress or senderAddress" };
};

export const GET_PUBLIC_CALL_REQUESTS = asyncHandler(async (req, res) => {
  const { limit, offset, ...addresses } = parseRequest(
    getPublicCallRequestsSchema,
    req,
  ).query;
  const filter = filterOf(addresses);
  if ("error" in filter) {
    res.status(400).json({ error: filter.error });
    return;
  }
  const page = await dbWrapper.getLatest(
    ["l2", "public-call-requests", filter.by, filter.address, limit, offset],
    () => db.l2PublicCall.getPublicCallRequestsPage(filter, { limit, offset }),
  );
  res.status(200).json(JSON.parse(page));
});

export const GET_STATS_PUBLIC_CALL_REQUESTS_SUMMARY = asyncHandler(
  async (req, res) => {
    const filter = filterOf(
      parseRequest(getPublicCallRequestsSummarySchema, req).query,
    );
    if ("error" in filter) {
      res.status(400).json({ error: filter.error });
      return;
    }
    const summary = await dbWrapper.getLatest(
      ["stats", "publicCallRequestsSummary", filter.by, filter.address],
      () => db.l2PublicCall.getPublicCallRequestsSummary(filter),
    );
    res.status(200).json(JSON.parse(summary));
  },
);
