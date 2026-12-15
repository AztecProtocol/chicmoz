import {
  ArtifactRefusal,
  type ArtifactVerification,
  verifyArtifactPayload,
} from "@chicmoz-pkg/contract-verification";
import { EventHandler } from "@chicmoz-pkg/message-bus";
import { isDatabaseConnectionError } from "@chicmoz-pkg/postgres-helper";
import {
  CompileSourceResultEvent,
  generateL2TopicName,
  getConsumerGroupId,
} from "@chicmoz-pkg/message-registry";
import { createHash } from "node:crypto";
import { SERVICE_NAME } from "../../constants.js";
import { L2_NETWORK_ID } from "../../environment.js";
import { logger } from "../../logger.js";
import { controllers as db } from "../../svcs/database/index.js";
import {
  readClassWithArtifact,
  storeArtifactIfAbsent,
} from "../../svcs/http-server/routes/controllers/contract-classes.js";

// Matches the orchestrator's publish log line, so the two can be compared.
const digest = (text: string) =>
  `artifact ${text.length} characters, sha256 ${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;

const INTERNAL_ERROR = "Internal error processing compilation result";

const onCompileSourceResult = async (event: CompileSourceResultEvent) => {
  const {
    jobId,
    status,
    artifactJson,
    sourceFiles,
    commitHash,
    aztecVersion,
    error,
    failureStage,
    compileOutput,
  } = event;

  logger.info(
    `Received compile source result for job ${jobId}: status=${status}`,
  );

  const ignored = () =>
    logger.warn(
      `Ignoring compile source result for job ${jobId}: the job is finished or out of time`,
    );

  /** Fails the job unless it is finished or past its write cutoff; true if it did. */
  const recordFailure = async (
    failure: Pick<
      Parameters<typeof db.l2Contract.updateSourceVerificationJobStatus>[0],
      "error" | "failureStage" | "compileOutput"
    >,
  ): Promise<boolean> => {
    const { updated } = await db.l2Contract.updateSourceVerificationJobStatus({
      jobId,
      status: "FAILED",
      aztecVersion,
      ...failure,
    });
    if (!updated) {
      ignored();
    }
    return updated;
  };

  try {
    // The job record, not the event, names the class.
    const job = await db.l2Contract.getSourceVerificationJob(jobId);
    if (!job) {
      logger.warn(
        `Ignoring compile source result for job ${jobId}: no such job`,
      );
      return;
    }
    if (job.expired) {
      ignored();
      return;
    }
    const { contractClassId, version } = job;

    if (status !== "success") {
      const errorMessage = error ?? `Compilation ${status.replace("_", " ")}`;
      if (
        await recordFailure({
          error: errorMessage,
          failureStage,
          compileOutput,
        })
      ) {
        logger.warn(`Source verification job ${jobId} failed: ${errorMessage}`);
      }
      return;
    }

    if (!artifactJson) {
      await recordFailure({
        error: "Compilation succeeded but no artifact was produced",
        failureStage: "ARTIFACT_DISCOVERY",
        compileOutput,
      });
      return;
    }

    const { updated } = await db.l2Contract.updateSourceVerificationJobStatus({
      jobId,
      status: "VERIFYING",
      aztecVersion,
    });
    if (!updated) {
      ignored();
      return;
    }

    const registeredClass = await readClassWithArtifact(
      contractClassId,
      version,
    );
    // Only the artifact check's refusal is reported as is; any other error is
    // recorded as internal here. Not in the outer catch: the check reads no
    // database, so an error code it carries must not pass for a lost
    // connection and deliver the result again.
    let verification: ArtifactVerification;
    try {
      verification = await verifyArtifactPayload(
        { stringifiedArtifactJson: artifactJson },
        registeredClass,
      );
    } catch (verifyError) {
      if (!(verifyError instanceof ArtifactRefusal)) {
        logger.error(
          `Source verification job ${jobId} artifact check error [${digest(artifactJson)}]: ${String(verifyError)}`,
        );
        await recordFailure({
          error: INTERNAL_ERROR,
          failureStage: "INTERNAL",
          compileOutput,
        });
        return;
      }
      logger.error(
        `Source verification job ${jobId} verification error: ${verifyError.message} (${verifyError.reason}) [${digest(artifactJson)}]`,
      );
      await recordFailure({
        error: `Verification failed: ${verifyError.message}`,
        failureStage: "ARTIFACT_VERIFICATION",
        compileOutput,
      });
      return;
    }
    if (!verification.isMatchingClassId) {
      logger.warn(
        `Source verification job ${jobId} artifact does not match: ${verification.reason} [${digest(artifactJson)}]`,
      );
      await recordFailure({
        error: "Compiled artifact does not match the contract class",
        failureStage: "ARTIFACT_VERIFICATION",
        compileOutput,
      });
      return;
    }

    // Construct source URL with the resolved commit hash (or fall back to
    // gitRef) so the link always points to an immutable revision on GitHub.
    let sourceCodeUrl = job.githubUrl;
    const treeRef = commitHash ?? job.gitRef;
    if (treeRef) {
      sourceCodeUrl += `/tree/${treeRef}`;
      if (job.subPath) {
        const trimmed = job.subPath.replace(/^\/+/, "");
        sourceCodeUrl += `/${trimmed}`;
      }
    }

    // Store source code and URL
    if (!sourceFiles || sourceFiles.length === 0) {
      await recordFailure({
        error:
          "Verification succeeded but no source files were produced (reader may have failed to parse output)",
        failureStage: "SOURCE_EXTRACTION",
        compileOutput,
      });
      return;
    }

    // Kept even if the job passes its deadline before its source is stored:
    // the artifact was checked against the class id, not against the job.
    if (!registeredClass.artifactJson) {
      await storeArtifactIfAbsent(registeredClass, verification);
    }
    const { written } = await db.l2Contract.storeVerifiedSource({
      jobId,
      contractClassId,
      version,
      sourceCode: sourceFiles,
      sourceCodeUrl,
      sourceCodeCommitHash: commitHash,
      aztecVersion,
    });
    if (!written) {
      await recordFailure({
        error: "Source code is already verified for this contract class",
      });
      return;
    }

    logger.info(
      `Source verification job ${jobId} completed successfully for contract class ${contractClassId}@${version}`,
    );
  } catch (outerError) {
    // A lost database connection is rethrown, so the result is delivered again
    // once the database answers. Any other error would fail again: the job
    // fails as internal instead of holding up every later result.
    if (isDatabaseConnectionError(outerError)) {
      throw outerError;
    }
    logger.error(
      `Unexpected error processing compile source result for job ${jobId}:`,
      outerError,
    );
    try {
      await recordFailure({
        error: INTERNAL_ERROR,
        failureStage: "INTERNAL",
      });
    } catch (updateError) {
      if (isDatabaseConnectionError(updateError)) {
        throw updateError;
      }
      logger.error(
        `Failed to update job ${jobId} status after error:`,
        updateError,
      );
    }
  }
};

export const compileSourceResultHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "compileSourceResultHandler",
  }),
  topic: generateL2TopicName(L2_NETWORK_ID, "COMPILE_SOURCE_RESULT_EVENT"),
  cb: onCompileSourceResult as (arg0: unknown) => Promise<void>,
};
