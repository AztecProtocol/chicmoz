import asyncHandler from "express-async-handler";
import { createHash } from "node:crypto";
import { OpenAPIObject } from "openapi3-ts/oas31";
import { parseRequest } from "@chicmoz-pkg/error-middleware";
import {
  L1_VALIDATOR_LATEST_EVENTS_ATTESTERS_MAX,
  L1_VALIDATOR_QUEUE_EVENTS_MAX,
  L1_VALIDATOR_QUEUE_EVENT_NAMES,
  L1_VALIDATOR_STATE_EVENTS_MAX,
  L1_VALIDATOR_STATE_EVENT_NAMES,
  chicmozL1L2ValidatorTotalsSchema,
  jsonStringify,
} from "@chicmoz-pkg/types";
import { controllers as db } from "../../../database/index.js";
import {
  getL1L2ValidatorL1EventsSchema,
  getL1L2ValidatorSchema,
  getL1L2ValidatorsLatestL1EventsSchema,
  getL1L2ValidatorsPaginatedSchema,
} from "../paths_and_validation.js";
import {
  dbWrapper,
  l1L2ValidatorHistoryResponse,
  l1L2ValidatorResponse,
  l1L2ValidatorResponseArray,
  l1ValidatorL1EventsResponse,
  l1ValidatorLatestL1EventsResponse,
} from "./utils/index.js";

export const openapi_GET_L1_L2_VALIDATORS: OpenAPIObject["paths"] = {
  "/l1/l2-validators": {
    get: {
      tags: ["L1", "l2-validators"],
      summary: "Get L1 and L2 validators",
      parameters: [
        {
          name: "limit",
          in: "query",
          schema: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            default: 20,
          },
        },
        {
          name: "offset",
          in: "query",
          schema: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
            default: 0,
          },
        },
      ],
      responses: l1L2ValidatorResponseArray,
    },
  },
};

export const GET_L1_L2_VALIDATORS = asyncHandler(async (req, res) => {
  const { limit, offset } = parseRequest(
    getL1L2ValidatorsPaginatedSchema,
    req,
  ).query;
  const validators = await dbWrapper.get(
    ["l1", "l2-validators", limit, offset],
    () => db.l1.getAllL1L2Validators(undefined, { limit, offset }),
  );
  if (!validators) {
    throw new Error("Validators not found");
  }
  res.status(200).json(JSON.parse(validators));
});

export const openapi_GET_L1_L2_VALIDATOR: OpenAPIObject["paths"] = {
  "/l1/l2-validators/{attesterAddress}": {
    get: {
      tags: ["L1", "l2-validators"],
      summary: "Get L1L2Validator",
      parameters: [
        {
          name: "attesterAddress",
          in: "path",
          required: true,
          schema: {
            type: "string",
            format: "hex",
          },
        },
      ],
      responses: l1L2ValidatorResponse,
    },
  },
};

export const GET_L1_L2_VALIDATOR = asyncHandler(async (req, res) => {
  const { attesterAddress } = parseRequest(getL1L2ValidatorSchema, req).params;
  // The lookup ignores letter case, so one cache entry serves every casing.
  const validator = await dbWrapper.get(
    ["l1", "l2-validators", attesterAddress.toLowerCase()],
    () => db.l1.getL1L2Validator(attesterAddress),
  );
  res.status(200).json(JSON.parse(validator));
});

export const openapi_GET_L1_L2_VALIDATOR_HISTORY: OpenAPIObject["paths"] = {
  "/l1/l2-validators/{attesterAddress}/history": {
    get: {
      tags: ["L1", "l2-validators"],
      summary: "Get L1L2Validator history",
      parameters: [
        {
          name: "attesterAddress",
          in: "path",
          required: true,
          schema: {
            type: "string",
            format: "hex",
          },
        },
      ],
      responses: l1L2ValidatorHistoryResponse,
    },
  },
};

export const GET_L1_L2_VALIDATOR_HISTORY = asyncHandler(async (req, res) => {
  const { attesterAddress } = parseRequest(getL1L2ValidatorSchema, req).params;
  const history = await dbWrapper.get(
    ["l1", "l2-validators", attesterAddress.toLowerCase(), "history"],
    () => db.l1.getL1L2ValidatorHistory(attesterAddress),
  );
  res.status(200).json(JSON.parse(history));
});

export const openapi_GET_L1_L2_VALIDATOR_L1_EVENTS: OpenAPIObject["paths"] = {
  "/l1/l2-validators/{attesterAddress}/l1-events": {
    get: {
      tags: ["L1", "l2-validators"],
      summary: "Get a validator's finalized L1 staking events",
      description: `Staking events naming the attester (any letter case), from the rollups the explorer knows, newest first: the newest ${L1_VALIDATOR_STATE_EVENTS_MAX} state-changing events (${L1_VALIDATOR_STATE_EVENT_NAMES.join(", ")}) and the newest ${L1_VALIDATOR_QUEUE_EVENTS_MAX} queue events (${L1_VALIDATOR_QUEUE_EVENT_NAMES.join(", ")}). \`truncated\` says whether older events of each kind exist.`,
      parameters: [
        {
          name: "attesterAddress",
          in: "path",
          required: true,
          schema: {
            type: "string",
            format: "hex",
          },
        },
      ],
      responses: l1ValidatorL1EventsResponse,
    },
  },
};

export const GET_L1_L2_VALIDATOR_L1_EVENTS = asyncHandler(async (req, res) => {
  const { attesterAddress } = parseRequest(
    getL1L2ValidatorL1EventsSchema,
    req,
  ).params;
  const events = await dbWrapper.get(
    ["l1", "l2-validators", attesterAddress, "l1-events"],
    () => db.l1.getValidatorL1Events(attesterAddress),
  );
  res.status(200).json(JSON.parse(events));
});

export const openapi_GET_L1_L2_VALIDATORS_LATEST_L1_EVENTS: OpenAPIObject["paths"] =
  {
    "/l1/l2-validators/l1-events-latest": {
      get: {
        tags: ["L1", "l2-validators"],
        summary: "Get each validator's newest finalized state-changing L1 event",
        parameters: [
          {
            name: "attesters",
            in: "query",
            required: true,
            description: `Up to ${L1_VALIDATOR_LATEST_EVENTS_ATTESTERS_MAX} comma-separated attester addresses. An attester without such an event is left out of the answer.`,
            schema: { type: "string" },
          },
        ],
        responses: l1ValidatorLatestL1EventsResponse,
      },
    },
  };

export const GET_L1_L2_VALIDATORS_LATEST_L1_EVENTS = asyncHandler(
  async (req, res) => {
    const { attesters } = parseRequest(
      getL1L2ValidatorsLatestL1EventsSchema,
      req,
    ).query;
    const attesterSet = createHash("sha256")
      .update(attesters.join(","))
      .digest("hex");
    const events = await dbWrapper.get(
      ["l1", "l2-validators", "l1-events-latest", attesterSet],
      () => db.l1.getLatestStakingEvents(attesters),
    );
    res.status(200).json(JSON.parse(events));
  },
);

export const openapi_GET_L1_L2_VALIDATOR_TOTALS: OpenAPIObject["paths"] = {
  "/l1/l2-validators/totals": {
    get: {
      tags: ["L1", "l2-validators"],
      summary: "Get validator totals by status",
      responses: {
        "200": {
          description: "Validator totals",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  total: { type: "integer" },
                  validating: { type: "integer" },
                  nonValidating: { type: "integer" },
                  statusCounts: {
                    type: "object",
                    additionalProperties: { type: "integer" },
                  },
                  totalStake: { type: "string", description: "uint256" },
                  validatingStake: { type: "string", description: "uint256" },
                  maxStake: { type: "string", description: "uint256" },
                  stakeByStatus: {
                    type: "object",
                    additionalProperties: {
                      type: "string",
                      description: "uint256",
                    },
                  },
                  rollCall: {
                    type: "object",
                    description:
                      "The newest roll call of the rollup's active set: when the listener read it (Unix ms) and, when that roll call carried it, the finalized L1 block it read.",
                    properties: {
                      observedAt: { type: "integer" },
                      l1BlockNumber: { type: "string" },
                    },
                    required: ["observedAt"],
                  },
                },
                required: [
                  "total",
                  "validating",
                  "nonValidating",
                  "statusCounts",
                ],
              },
            },
          },
        },
      },
    },
  },
};

export const GET_L1_L2_VALIDATOR_TOTALS = asyncHandler(async (_req, res) => {
  const totals = await dbWrapper.get(["l1", "l2-validators", "totals"], () =>
    db.l1.getValidatorTotals(),
  );
  const parsedTotals = chicmozL1L2ValidatorTotalsSchema.parse(
    JSON.parse(totals),
  );
  res.status(200).json(JSON.parse(jsonStringify(parsedTotals)));
});
