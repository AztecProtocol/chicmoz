import { parseRequest } from "@chicmoz-pkg/error-middleware";
import { githubRepositoryUrlSchema } from "@chicmoz-pkg/types";
import asyncHandler from "express-async-handler";
import { randomUUID } from "crypto";
import { OpenAPIObject } from "openapi3-ts/oas31";
import {
  ARCHIVE_MODE,
  CLIENT_ADDRESS,
  CLIENT_ADDRESS_DIGEST_KEY,
  SOURCE_VERIFICATION_DEADLINE_MINUTES,
} from "../../../../environment.js";
import { logger } from "../../../../logger.js";
import { controllers as db } from "../../../database/index.js";
import { publishMessage } from "../../../message-bus/index.js";
import { requesterDigest, requesterOf } from "../../requester-key.js";
import {
  getContractClassSourceSchema,
  getVerifySourceJobSchema,
  postVerifySourceSchema,
} from "../paths_and_validation.js";

const MAX_UNFINISHED_JOBS_PER_REQUESTER = 3;

export const openapi_POST_VERIFY_SOURCE: OpenAPIObject["paths"] = {
  "/l2/contract-classes/{classId}/versions/{version}/verify-source": {
    post: {
      tags: ["L2", "contract-classes", "source-verification"],
      summary: "Submit a source code verification request",
      parameters: [
        {
          name: "classId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                githubUrl: { type: "string" },
                gitRef: { type: "string" },
                subPath: { type: "string" },
              },
              required: ["githubUrl"],
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Source code already verified",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  jobId: { type: "string", nullable: true },
                  status: { type: "string" },
                  sourceCodeUrl: { type: "string" },
                },
              },
            },
          },
        },
        "202": {
          description: "Verification job created",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  jobId: { type: "string" },
                  status: { type: "string" },
                },
              },
            },
          },
        },
        "400": {
          description:
            "Invalid request, or the request does not identify the client's address",
        },
        "404": { description: "Contract class not found" },
        "429": {
          description:
            "The requester already has 3 unfinished verification requests within their deadline",
        },
        "503": { description: "Source verification is unavailable (archived rollup)" },
      },
    },
  },
};

export const POST_VERIFY_SOURCE = asyncHandler(async (req, res) => {
  const {
    params: { contractClassId, version },
    body: { githubUrl, gitRef, subPath },
  } = parseRequest(postVerifySourceSchema, req);

  if (ARCHIVE_MODE) {
    res.status(503).json({
      error: "Source verification is unavailable for an archived rollup.",
    });
    return;
  }

  const requester = requesterOf(req, CLIENT_ADDRESS);
  if (requester === null) {
    logger.warn(
      CLIENT_ADDRESS
        ? `Refused a source verification request: its ${CLIENT_ADDRESS.header} header does not hold exactly one ${CLIENT_ADDRESS.format} address`
        : "Refused a source verification request: its connection has no address",
    );
    res.status(400).json({
      error: "The request does not identify the client's address.",
    });
    return;
  }

  // Verify the contract class exists in the DB
  const contractClass = await db.l2Contract.getL2RegisteredContractClass(
    contractClassId,
    version,
  );
  if (!contractClass) {
    res.status(404).json({ error: "Contract class not found" });
    return;
  }

  // Check if source code is already verified — return a consistent response shape
  if (contractClass.sourceCodeUrl) {
    res.status(200).json({
      jobId: null,
      status: "VERIFIED",
      sourceCodeUrl: contractClass.sourceCodeUrl,
    });
    return;
  }

  if (!githubRepositoryUrlSchema.safeParse(githubUrl).success) {
    res.status(400).json({
      error: "Invalid GitHub URL. Must be a public GitHub repository URL.",
    });
    return;
  }

  const jobId = randomUUID();

  const created = await db.l2Contract.createSourceVerificationJobWithinLimit({
    id: jobId,
    contractClassId,
    version,
    githubUrl,
    gitRef,
    subPath,
    requester: requesterDigest(requester, CLIENT_ADDRESS_DIGEST_KEY),
    limit: MAX_UNFINISHED_JOBS_PER_REQUESTER,
  });
  if (!created) {
    res.status(429).json({
      error:
        "Too many concurrent verification requests. Please try again later.",
    });
    return;
  }

  // Publish compile request to Kafka
  try {
    await publishMessage("COMPILE_SOURCE_REQUEST_EVENT", {
      jobId,
      contractClassId,
      version,
      githubUrl,
      gitRef,
      subPath,
    });

    // Update job status to COMPILING now that the request has been published
    await db.l2Contract.updateSourceVerificationJobStatus({
      jobId,
      status: "COMPILING",
    });
  } catch (error) {
    logger.error(
      `Failed to publish compile request for job ${jobId}: ${String(error)}`,
    );
    await db.l2Contract.updateSourceVerificationJobStatus({
      jobId,
      status: "FAILED",
      error: "Failed to submit compilation request",
      failureStage: "INTERNAL",
      compileOutput: "Failed to submit compilation request",
    });
    res.status(500).json({ error: "Failed to submit compilation request" });
    return;
  }

  logger.info(
    `Source verification job ${jobId} created for contract class ${contractClassId}@${version}`,
  );

  res.status(202).json({
    jobId,
    status: "COMPILING",
  });
});

export const openapi_GET_VERIFY_SOURCE_JOB: OpenAPIObject["paths"] = {
  "/l2/contract-classes/{classId}/versions/{version}/verify-source/{jobId}": {
    get: {
      tags: ["L2", "contract-classes", "source-verification"],
      summary: "Get the status of a source verification job",
      parameters: [
        {
          name: "classId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "jobId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description:
            "Verification job status. A request with no result once its deadline has passed reads as FAILED, with failureStage TIMEOUT.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  contractClassId: { type: "string" },
                  version: { type: "number" },
                  githubUrl: { type: "string" },
                  gitRef: { type: "string", nullable: true },
                  subPath: { type: "string", nullable: true },
                  aztecVersion: { type: "string", nullable: true },
                  status: { type: "string" },
                  commitHash: { type: "string", nullable: true },
                  error: { type: "string", nullable: true },
                  failureStage: { type: "string", nullable: true },
                  compileOutput: { type: "string", nullable: true },
                  createdAt: { type: "string" },
                  updatedAt: { type: "string" },
                },
              },
            },
          },
        },
        "404": { description: "Job not found" },
      },
    },
  },
};

export const GET_VERIFY_SOURCE_JOB = asyncHandler(async (req, res) => {
  const {
    params: { contractClassId, version, jobId },
  } = parseRequest(getVerifySourceJobSchema, req);

  const job = await db.l2Contract.getSourceVerificationJob(jobId);
  if (!job) {
    res.status(404).json({ error: "Verification job not found" });
    return;
  }

  // Validate that the job belongs to the contract class/version in the URL
  if (job.contractClassId !== contractClassId || job.version !== version) {
    res.status(404).json({ error: "Verification job not found" });
    return;
  }

  const { status, error, failureStage } = job.expired
    ? {
        status: "FAILED" as const,
        error: `Verification did not finish within ${SOURCE_VERIFICATION_DEADLINE_MINUTES} minutes of the request. Submit it again.`,
        failureStage: "TIMEOUT" as const,
      }
    : job;

  res.status(200).json({
    id: job.id,
    contractClassId: job.contractClassId,
    version: job.version,
    githubUrl: job.githubUrl,
    gitRef: job.gitRef,
    subPath: job.subPath,
    aztecVersion: job.aztecVersion,
    commitHash: job.commitHash,
    status,
    error,
    failureStage,
    compileOutput: job.compileOutput,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });
});

export const openapi_GET_CONTRACT_CLASS_SOURCE: OpenAPIObject["paths"] = {
  "/l2/contract-classes/{classId}/versions/{version}/source": {
    get: {
      tags: ["L2", "contract-classes", "source-verification"],
      summary: "Get verified source code for a contract class",
      parameters: [
        {
          name: "classId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "Verified source code",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  contractClassId: { type: "string" },
                  version: { type: "number" },
                  sourceCodeUrl: { type: "string" },
                  sourceCodeCommitHash: { type: "string", nullable: true },
                  gitRef: { type: "string", nullable: true },
                  aztecVersion: { type: "string", nullable: true },
                  sourceCode: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        path: { type: "string" },
                        content: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "404": {
          description: "Contract class not found or source not verified",
        },
      },
    },
  },
};

export const GET_CONTRACT_CLASS_SOURCE = asyncHandler(async (req, res) => {
  const {
    params: { contractClassId, version },
  } = parseRequest(getContractClassSourceSchema, req);

  const contractClass = await db.l2Contract.getL2RegisteredContractClass(
    contractClassId,
    version,
    false,
  );

  if (!contractClass) {
    res.status(404).json({ error: "Contract class not found" });
    return;
  }

  if (!contractClass.sourceCodeUrl) {
    res.status(404).json({
      error: "Source code has not been verified for this contract class",
    });
    return;
  }

  // We need to query the DB directly for the sourceCode jsonb field
  // since it's not part of the standard contract class schema
  const sourceData = await db.l2Contract.getContractClassSourceCode(
    contractClassId,
    version,
  );

  res.status(200).json({
    contractClassId,
    version,
    sourceCodeUrl: sourceData.sourceCodeUrl ?? contractClass.sourceCodeUrl,
    sourceCodeCommitHash: sourceData.sourceCodeCommitHash,
    gitRef: sourceData.gitRef,
    aztecVersion: sourceData.aztecVersion,
    sourceCode: sourceData.sourceCode,
  });
});
