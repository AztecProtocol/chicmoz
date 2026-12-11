import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { OUTPUT_LINE_LENGTH } from "../../src/svcs/job-manager/backends/k8s-output.js";

/** `bytes` gzipped, then `after`, in the reader's base64 lines. */
export const base64Lines = (bytes: Buffer, after = Buffer.alloc(0)): string[] =>
  Buffer.concat([gzipSync(bytes), after])
    .toString("base64")
    .match(new RegExp(`.{1,${OUTPUT_LINE_LENGTH}}`, "g")) ?? [];

/**
 * The lines the reader prints for `artifact`, its markers carrying `nonce`;
 * `edit` changes the artifact's lines and the check first.
 */
export const readerBlock = (
  artifact: Buffer,
  nonce: string,
  edit: (sections: { artifact: string[]; check: string[] }) => void = () =>
    undefined,
): string[] => {
  const marker = (name: string) => `===${name}:${nonce}===`;
  const sections = {
    artifact: base64Lines(artifact),
    check: [
      `artifact ${createHash("sha256").update(artifact).digest("hex")} ${artifact.length}`,
    ],
  };
  edit(sections);
  return [
    marker("ARTIFACT_GZIP_BASE64_START"),
    ...sections.artifact,
    marker("ARTIFACT_GZIP_BASE64_END"),
    marker("READER_CHECK_START"),
    ...sections.check,
    marker("READER_CHECK_END"),
  ];
};
