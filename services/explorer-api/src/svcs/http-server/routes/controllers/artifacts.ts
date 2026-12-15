import { Fr } from "@aztec-labs/aztec.js/fields";
import { NotFoundError, parseRequest } from "@chicmoz-pkg/error-middleware";
import asyncHandler from "express-async-handler";
import { OpenAPIObject } from "openapi3-ts/oas31";
import { getProtocolContractArtifactByHash } from "../../../../utils/protocol-contracts.js";
import { getVerifiedStandard } from "../../../../utils/standard-contracts.js";
import { controllers as db } from "../../../database/index.js";
import {
  getArtifactsByArtifactHashSchema,
  postContrctClassStandardArtifactSchema,
} from "../paths_and_validation.js";
import {
  artifactRefusalText,
  readClassWithArtifact,
  storeArtifactIfAbsent,
} from "./contract-classes.js";
import { dbWrapper } from "./utils/index.js";

export const openapi_GET_L2_ARTIFACTS_BY_ARTIFACT_HASH: OpenAPIObject["paths"] =
  {
    "/l2/artifacts/{artifactHash}": {
      get: {
        tags: ["L2", "artifacts"],
        summary: "Get artifact JSON by artifact hash",
        parameters: [
          {
            name: "artifactHash",
            in: "path",
            required: true,
            schema: {
              type: "string",
            },
          },
        ],
        responses: {
          "200": {
            description: "Artifact JSON",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                },
              },
            },
          },
          "404": {
            description: "Artifact not found",
          },
        },
      },
    },
  };

export const GET_L2_ARTIFACTS_BY_ARTIFACT_HASH = asyncHandler(
  async (req, res) => {
    const { artifactHash } = parseRequest(
      getArtifactsByArtifactHashSchema,
      req,
    ).params;
    const protocolArtifact = getProtocolContractArtifactByHash(artifactHash);
    if (protocolArtifact) {
      res.status(200).json(protocolArtifact);
      return;
    }
    const artifactJson = await dbWrapper.get(
      ["l2", "artifacts", artifactHash],
      () => db.l2Contract.getArtifactByHash(artifactHash),
    );

    if (!artifactJson) {
      res.status(404).json({ error: "Artifact not found" });
      return;
    }

    // Return the raw artifact JSON without any wrapper
    res.status(200).json(JSON.parse(artifactJson));
  },
);

export const POST_L2_REGISTERED_CONTRACT_CLASS_STANDARD_ARTIFACT = asyncHandler(
  async (req, res) => {
    const {
      params: { contractClassId, version: classVersion },
      body: standardData,
    } = parseRequest(postContrctClassStandardArtifactSchema, req);

    try {
      const registeredClass = await readClassWithArtifact(
        contractClassId,
        classVersion,
      );
      if (registeredClass.artifactJson) {
        res.status(200).json(registeredClass);
        return;
      }
      const { classId, artifact } = await getVerifiedStandard(standardData);
      if (!classId.equals(Fr.fromString(registeredClass.contractClassId))) {
        res.status(400).send(artifactRefusalText.CLASS_ID_MISMATCH);
        return;
      }
      const { written, contractClass } = await storeArtifactIfAbsent(
        registeredClass,
        artifact,
        standardData,
      );
      res.status(written ? 201 : 200).json(contractClass);
    } catch (error) {
      // Only a class that is not registered is the client's: the request
      // schema accepts only bundled standards, so any other error is a fault.
      if (error instanceof NotFoundError) {
        res.status(404).send(error.message);
        return;
      }
      throw error;
    }
  },
);
