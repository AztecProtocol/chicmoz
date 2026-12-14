import { parseRequest } from "@chicmoz-pkg/error-middleware";
import {
  chicmozL2EpochSchema,
  chicmozL2EpochSummarySchema,
} from "@chicmoz-pkg/types";
import asyncHandler from "express-async-handler";
import { OpenAPIObject } from "openapi3-ts/oas31";
import { z } from "zod";
import { getEpoch } from "../../../database/controllers/l2-epoch/get.js";
import { getEpochs } from "../../../database/controllers/l2-epoch/list.js";
import { getEpochSchema, getEpochsSchema } from "../paths_and_validation.js";
import { fromCache, sendWithFreshStatuses } from "./utils/cached-summaries.js";
import {
  dbWrapper,
  epochResponse,
  epochSummaryResponseArray,
} from "./utils/index.js";

const NUMBER_PARAMETER = {
  type: "string",
  pattern: "^[0-9]{1,19}$",
  description: "A decimal epoch number, at most 9223372036854775807.",
} as const;

const EPOCH_TEXT =
  "An epoch is `epochDuration` consecutive slots of the current rollup; epoch e starts at slot e × `epochDuration`. It is listed while a stored canonical block of the current rollup version in its slots carries a checkpoint number. Its checkpoints, at most 32, are those whose own response gives it as `epoch`; its block and transaction counts and its first and last block cover their blocks as the checkpoint responses list them. `proofs` are those its lowest checkpoint with an L1 proposal lists: a proof covers its epoch from the first checkpoint up to its end. `status` is the native status of its last block, from the current L2 tips. A proof landed `l1BlockTimestamp` − `endTimestamp` ms after the epoch closed, negative when before; `fullProofTimestamp` − `endTimestamp` is that of the first proof to reach its last checkpoint. No epoch is listed while the rollup's epoch length is not stored.";

export const openapi_GET_L2_EPOCHS: OpenAPIObject["paths"] = {
  "/l2/epochs": {
    get: {
      tags: ["L2", "epochs"],
      summary: "Get a page of epochs, highest number first",
      description: EPOCH_TEXT,
      parameters: [
        {
          name: "from",
          in: "query",
          schema: {
            ...NUMBER_PARAMETER,
            description:
              "The highest epoch number to return, inclusive; the newest epoch when absent; at most 9223372036854775807.",
          },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 12, default: 10 },
        },
      ],
      responses: {
        ...epochSummaryResponseArray,
        "400": { description: "Malformed `from` or `limit`" },
      },
    },
  },
};

export const GET_L2_EPOCHS = asyncHandler(async (req, res) => {
  const { from, limit } = parseRequest(getEpochsSchema, req).query;
  const epochs = await dbWrapper.getOnChain(
    ["l2", "epochs", "page", from, limit],
    () => getEpochs({ from, limit }),
  );
  const page = fromCache(z.array(chicmozL2EpochSummarySchema), epochs);
  await sendWithFreshStatuses(res, page, page);
});

export const openapi_GET_L2_EPOCH: OpenAPIObject["paths"] = {
  "/l2/epochs/{epochNumber}": {
    get: {
      tags: ["L2", "epochs"],
      summary: "Get an epoch by number, with its checkpoints",
      description: EPOCH_TEXT,
      parameters: [
        {
          name: "epochNumber",
          in: "path",
          required: true,
          schema: NUMBER_PARAMETER,
        },
      ],
      responses: {
        ...epochResponse,
        "400": { description: "Malformed epoch number" },
        "404": {
          description:
            "No stored canonical block of the current rollup version in the epoch's slots carries a checkpoint number, or the rollup's epoch length is not stored yet",
        },
      },
    },
  },
};

export const GET_L2_EPOCH = asyncHandler(async (req, res) => {
  const { epochNumber } = parseRequest(getEpochSchema, req).params;
  const epoch = await dbWrapper.getOnChain(["l2", "epochs", epochNumber], () =>
    getEpoch(epochNumber),
  );
  const detail = fromCache(chicmozL2EpochSchema, epoch);
  await sendWithFreshStatuses(res, detail, [detail, ...detail.checkpoints]);
});
