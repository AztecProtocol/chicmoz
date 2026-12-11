import { type SubmitJobCommandInput } from "@aws-sdk/client-batch";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type JobState,
  MAX_JOB_OUTPUT_BYTES,
} from "../../src/svcs/job-manager/backend.js";
import {
  buildUploadStep,
  createAwsBatchBackend,
} from "../../src/svcs/job-manager/backends/aws-batch.js";
import {
  JobOutputTooLarge,
  RESULT_UPLOAD_EXIT_CODE,
} from "../../src/svcs/job-manager/job-output.js";
import { jobName } from "../../src/svcs/job-manager/naming.js";

// Signs and reads real objects in the bucket COMPILE_OUTPUT_TEST_BUCKET names,
// with the credentials and region (AWS_REGION) of the environment. Batch is
// stubbed; S3 is not, since no emulator shows how the SDK's signer, curl and
// S3 agree on headers, encoding and checksums.
const mocks = vi.hoisted(() => {
  // environment.ts parses these at import.
  process.env.AWS_BATCH_OUTPUT_BUCKET =
    process.env.COMPILE_OUTPUT_TEST_BUCKET ?? "";
  process.env.AWS_BATCH_JOB_QUEUE = "compile-queue";
  process.env.AWS_BATCH_EXECUTION_ROLE_ARN =
    "arn:aws:iam::000000000000:role/compile";
  return {
    batchSend: vi.fn(),
    logged: [] as string[],
  };
});

vi.mock("../../src/logger.js", () => {
  const log = (line: string) => {
    mocks.logged.push(line);
  };
  return { logger: { error: log, info: log, warn: log } };
});
vi.mock("@aws-sdk/client-batch", () => {
  class Command {
    constructor(readonly input: unknown) {}
  }
  return {
    BatchClient: class {
      send = mocks.batchSend;
    },
    DescribeJobDefinitionsCommand: class DescribeJobDefinitionsCommand extends Command {},
    DescribeJobsCommand: class DescribeJobsCommand extends Command {},
    ListJobsCommand: class ListJobsCommand extends Command {},
    RegisterJobDefinitionCommand: class RegisterJobDefinitionCommand extends Command {},
    SubmitJobCommand: class SubmitJobCommand extends Command {},
  };
});

const running = new AbortController().signal;
const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

describe.skipIf(!process.env.COMPILE_OUTPUT_TEST_BUCKET)(
  "result object store on real S3",
  () => {
    // Made in beforeAll: a skipped suite runs neither hook.
    let staged = "";
    const backend = createAwsBatchBackend({
      s3ClientConfig: { region: process.env.AWS_REGION ?? "us-east-1" },
    });
    const submitted: SubmitJobCommandInput[] = [];
    mocks.batchSend.mockImplementation(
      (command: { constructor: { name: string }; input: unknown }) => {
        const name = command.constructor.name;
        if (name === "SubmitJobCommand") {
          submitted.push(command.input as SubmitJobCommandInput);
        }
        return Promise.resolve(
          {
            DescribeJobDefinitionsCommand: { jobDefinitions: [] },
            RegisterJobDefinitionCommand: {
              jobDefinitionArn: "arn:job-definition",
            },
            SubmitJobCommand: { jobId: "batch-job" },
          }[name],
        );
      },
    );

    beforeAll(() => {
      staged = mkdtempSync(join(tmpdir(), "output-store-"));
    });

    afterAll(() => {
      rmSync(staged, { recursive: true, force: true });
    });

    /** A launched job's state and the upload URL it was signed. */
    const launch = async () => {
      await backend.init();
      const jobId = randomUUID();
      const state: JobState = {
        jobId,
        backendJobName: jobName(jobId),
        contractClassId: `0x${"ab".repeat(32)}`,
        version: 1,
        githubUrl: "https://github.com/example/aztec-token",
        commitHash: "0123456789abcdef0123456789abcdef01234567",
        aztecVersion: "v6.0.0",
        compilerImage: "contract-compiler:6.0.0",
        createdAt: new Date(),
      };
      await backend.launch(state, "true", running);
      const url =
        submitted
          .find((input) => input.jobName === state.backendJobName)
          ?.containerOverrides?.environment?.find(
            ({ name }) => name === "RESULT_UPLOAD_URL",
          )?.value ?? "";
      const signed = mocks.logged.find((line) =>
        line.startsWith(`Signed the result upload of jobId=${jobId}: `),
      );
      // The record a maintainer reads: the credentials' remaining validity and the URL's length.
      process.stdout.write(`${signed}\n`);
      return { state, url };
    };

    /** Runs the job's upload step on `artifact` with the host's curl. */
    const upload = (artifact: Buffer, url: string) => {
      rmSync(join(staged, "artifact"), { recursive: true, force: true });
      mkdirSync(join(staged, "artifact"));
      writeFileSync(join(staged, "artifact", "artifact.json"), artifact);
      return spawnSync(
        "/bin/sh",
        [
          "-c",
          `set -e\nresult_upload_url="$RESULT_UPLOAD_URL"\nunset RESULT_UPLOAD_URL\n${buildUploadStep().replaceAll("/output", staged)}`,
        ],
        {
          env: { ...process.env, RESULT_UPLOAD_URL: url },
          encoding: "utf8",
          timeout: 120_000,
        },
      );
    };

    it("accepts the upload step's PUT of the largest fixture through a URL the backend signs, and reads back the same bytes", async () => {
      const artifact = readFileSync(
        fileURLToPath(
          new URL(
            "../../../event-cannon/src/contract-projects/ExplorerShowcase/target/explorer_showcase-ExplorerShowcase.json",
            import.meta.url,
          ),
        ),
      );
      const { state, url } = await launch();

      const uploaded = upload(artifact, url);

      expect(uploaded.status, uploaded.stdout).toBe(0);
      expect(sha256(await backend.fetchArtifact(state, running))).toBe(
        sha256(artifact),
      );
    }, 180_000);

    it("refuses the URL with its key changed", async () => {
      const { url } = await launch();
      const changed = new URL(url);
      changed.pathname = changed.pathname.replace(/\.json$/, "-other.json");

      const uploaded = upload(Buffer.from("{}"), changed.href);

      expect(uploaded.status).toBe(RESULT_UPLOAD_EXIT_CODE);
      expect(uploaded.stdout).toContain("Result upload failed: HTTP 403");
    }, 60_000);

    it("refuses an object one byte over the bound as too large", async () => {
      const { state, url } = await launch();

      const uploaded = upload(Buffer.alloc(MAX_JOB_OUTPUT_BYTES + 1), url);

      expect(uploaded.status, uploaded.stdout).toBe(0);
      await expect(
        backend.fetchArtifact(state, running),
      ).rejects.toBeInstanceOf(JobOutputTooLarge);
    }, 180_000);
  },
);
