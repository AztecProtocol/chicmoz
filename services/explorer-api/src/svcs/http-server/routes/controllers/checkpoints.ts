import { parseRequest } from "@chicmoz-pkg/error-middleware";
import {
  chicmozL2CheckpointSchema,
  chicmozL2CheckpointSummarySchema,
} from "@chicmoz-pkg/types";
import asyncHandler from "express-async-handler";
import { OpenAPIObject } from "openapi3-ts/oas31";
import { z } from "zod";
import { getCheckpoint } from "../../../database/controllers/l2-checkpoint/get.js";
import { getCheckpoints } from "../../../database/controllers/l2-checkpoint/list.js";
import {
  getCheckpointSchema,
  getCheckpointsSchema,
} from "../paths_and_validation.js";
import { fromCache, sendWithFreshStatuses } from "./utils/cached-summaries.js";
import {
  checkpointResponse,
  checkpointSummaryResponseArray,
  dbWrapper,
} from "./utils/index.js";

const NUMBER_PARAMETER = {
  type: "string",
  pattern: "^[0-9]{1,19}$",
  description: "A decimal checkpoint number, at most 9223372036854775807.",
} as const;

const CHECKPOINT_TEXT =
  "A checkpoint is the group of blocks of one slot that one L1 proposal covers; it is listed while a stored canonical block carries its number. `status` is the native status of its last block, from the current L2 tips.";

export const openapi_GET_L2_CHECKPOINTS: OpenAPIObject["paths"] = {
  "/l2/checkpoints": {
    get: {
      tags: ["L2", "checkpoints"],
      summary: "Get a page of checkpoints, highest number first",
      description: CHECKPOINT_TEXT,
      parameters: [
        {
          name: "from",
          in: "query",
          schema: {
            ...NUMBER_PARAMETER,
            description:
              "The highest checkpoint number to return, inclusive; the newest checkpoint when absent; at most 9223372036854775807.",
          },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        },
      ],
      responses: {
        ...checkpointSummaryResponseArray,
        "400": { description: "Malformed `from` or `limit`" },
      },
    },
  },
};

export const GET_L2_CHECKPOINTS = asyncHandler(async (req, res) => {
  const { from, limit } = parseRequest(getCheckpointsSchema, req).query;
  const checkpoints = await dbWrapper.getOnChain(
    ["l2", "checkpoints", "page", from, limit],
    () => getCheckpoints({ from, limit }),
  );
  const page = fromCache(
    z.array(chicmozL2CheckpointSummarySchema),
    checkpoints,
  );
  await sendWithFreshStatuses(res, page, page);
});

export const openapi_GET_L2_CHECKPOINT: OpenAPIObject["paths"] = {
  "/l2/checkpoints/{checkpointNumber}": {
    get: {
      tags: ["L2", "checkpoints"],
      summary: "Get a checkpoint by number",
      description: `${CHECKPOINT_TEXT} The proposal shown is the one under the current rollup whose archive root a canonical block of the number carries; \`blocks\` are that block and the blocks of its slot below it that are linked to it, the blocks that show the proposal. While no proposal matches, \`blocks\` are the highest block of the number and the blocks of its slot below it that are linked to it, \`proposedOnL1\` and \`archiveRoot\` are null, \`proofs\` is empty, and \`otherProposals\` may list proposals. A number that more than 256 canonical blocks carry shows no L1 data.`,
      parameters: [
        {
          name: "checkpointNumber",
          in: "path",
          required: true,
          schema: NUMBER_PARAMETER,
        },
      ],
      responses: {
        ...checkpointResponse,
        "400": { description: "Malformed checkpoint number" },
        "404": {
          description:
            "No stored canonical block of the current rollup version carries the number",
        },
      },
    },
  },
};

export const GET_L2_CHECKPOINT = asyncHandler(async (req, res) => {
  const { checkpointNumber } = parseRequest(getCheckpointSchema, req).params;
  const checkpoint = await dbWrapper.getOnChain(
    ["l2", "checkpoints", checkpointNumber],
    () => getCheckpoint(checkpointNumber),
  );
  const detail = fromCache(chicmozL2CheckpointSchema, checkpoint);
  await sendWithFreshStatuses(res, detail, [detail]);
});
