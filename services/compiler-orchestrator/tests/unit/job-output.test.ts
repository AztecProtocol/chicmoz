import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  detectFailureStage,
  IncompleteJobOutput,
  parseJobResults,
} from "../../src/svcs/job-manager/job-output.js";
import { buildReaderScript } from "../../src/svcs/job-manager/scripts.js";

const SIZE = 256 * 1024;

/** `head`, then `unit` repeated up to SIZE. */
const filled = (unit: string, head = "") =>
  head + unit.repeat(Math.floor((SIZE - head.length) / unit.length));

const COMMIT_SECTION = "===COMMIT_HASH_START===\nabc\n===COMMIT_HASH_END===\n";
const ARTIFACT_SECTION = "===ARTIFACT_START===\n{}\n===ARTIFACT_END===\n";
const SOURCES_SECTION = "===SOURCES_START===\n===SOURCES_END===\n";

const outcomeOf = (run: () => unknown): unknown => {
  try {
    return run();
  } catch (error) {
    return (error as Error).message;
  }
};

describe("detectFailureStage", () => {
  it.each([
    [
      "a repository not found",
      "CLONE",
      "ERROR: Repository example/token not found",
    ],
    [
      "a repository line and a later not-found line",
      "INTERNAL",
      "repository example/token\nnot found",
    ],
    [
      "a repository not found on the second line",
      "CLONE",
      "repository a\nrepository b not found",
    ],
    [
      "a transpiler panic",
      "TRANSPILATION",
      "thread '<unnamed>' panicked at src/transpile.rs:10:5",
    ],
    [
      "a transpiler panic whose header spans two lines",
      "TRANSPILATION",
      "thread '\n<unnamed>' panicked at x: transpile failed",
    ],
    [
      "a panic followed by a line about the transpiler",
      "INTERNAL",
      "thread '<unnamed>' panicked at src/main.rs:1\ntranspile",
    ],
  ])("reads %s as %s", (_, stage, compileLog) => {
    expect(detectFailureStage({ compileLog })).toBe(stage);
  });
});

/** The reader's check over an artifact and its source records, as the reader script computes it. */
const checkOf = (artifact: string, records: string[]) => {
  const lines = artifact.split("\n").filter((line) => line.length > 0);
  return [
    "===READER_CHECK_START===",
    String(lines.length),
    createHash("sha256")
      .update(lines.map((line) => `${line}\n`).join(""))
      .digest("hex"),
    String(records.length),
    "===READER_CHECK_END===",
  ];
};

describe("parseJobResults", () => {
  it("takes the first commit hash and source listing, the listing's markers on lines of their own", () => {
    const records = ['{"path":"a.nr","content":"x"}'];
    const readerLog = [
      "===COMMIT_HASH_START===",
      "first",
      "===COMMIT_HASH_END===",
      "===COMMIT_HASH_START===",
      "second",
      "===COMMIT_HASH_END===",
      "===ARTIFACT_START===",
      '{"a":1}',
      "===ARTIFACT_END===",
      "x===SOURCES_START===",
      "===SOURCES_START===",
      ...records,
      "===SOURCES_END===",
      "===SOURCES_START===",
      '{"path":"b.nr","content":"y"}',
      "===SOURCES_END===",
      ...checkOf('{"a":1}', records),
    ].join("\n");

    expect(parseJobResults(readerLog)).toEqual({
      commitHash: "first",
      artifactJson: '{"a":1}',
      sourceFiles: [{ path: "a.nr", content: "x" }],
    });
  });

  const artifact = ["{", '  "a": 1,', '  "b": [', "    2", "  ]", "}"].join(
    "\n",
  );
  const records = [
    '{"path":"a.nr","content":"x"}',
    '{"path":"b.nr","content":"y"}',
  ];
  const readerLog = (
    lines: string[] = artifact.split("\n"),
    sources = records,
    check = checkOf(artifact, records),
  ) =>
    [
      "===COMMIT_HASH_START===",
      "abc",
      "===COMMIT_HASH_END===",
      "===ARTIFACT_START===",
      ...lines,
      "",
      "===ARTIFACT_END===",
      "===SOURCES_START===",
      ...sources,
      "===SOURCES_END===",
      ...check,
    ].join("\n");

  it("returns a read that matches the reader's check", () => {
    expect(parseJobResults(readerLog())).toEqual({
      commitHash: "abc",
      artifactJson: artifact,
      sourceFiles: [
        { path: "a.nr", content: "x" },
        { path: "b.nr", content: "y" },
      ],
    });
  });

  // A log store serving a finished job's log before all of it drops whole runs of lines.
  it.each([
    [
      "artifact lines that leave valid JSON",
      readerLog(["{", '  "a": 1', "}"]),
      "Read 3 of 6 artifact lines and 2 of 2 source records, or the artifact differs",
    ],
    [
      "a source record",
      readerLog(undefined, records.slice(1)),
      "Read 6 of 6 artifact lines and 1 of 2 source records, or the artifact differs",
    ],
    [
      "nothing, but a changed artifact line",
      readerLog(artifact.replace("2", "3").split("\n")),
      "Read 6 of 6 artifact lines and 2 of 2 source records, or the artifact differs",
    ],
    [
      "the check",
      readerLog(undefined, undefined, []),
      "Could not parse the reader's check from compile job logs",
    ],
  ])("refuses a read missing %s as incomplete", (_, log, message) => {
    expect(() => parseJobResults(log)).toThrow(
      new IncompleteJobOutput(message),
    );
    expect(() => parseJobResults(log)).toThrow(IncompleteJobOutput);
  });

  // The host's /bin/sh, awk and sha256sum run the reader script, over a compiled artifact.
  it.skipIf(process.platform !== "linux")(
    "refuses a real artifact read without a function's attributes, which still parses",
    () => {
      const artifactFile = fileURLToPath(
        new URL(
          "../../../event-cannon/src/contract-projects/ExplorerShowcase/target/explorer_showcase-ExplorerShowcase.json",
          import.meta.url,
        ),
      );
      const output = mkdtempSync(join(tmpdir(), "reader-output-"));
      try {
        mkdirSync(join(output, "artifact"));
        mkdirSync(join(output, "source"));
        copyFileSync(artifactFile, join(output, "artifact", "artifact.json"));
        writeFileSync(join(output, "source", "Nargo.toml"), "[package]\n");
        writeFileSync(join(output, "commit_hash"), "abc\n");
        // The script reads the job's fixed /output mount.
        const run = spawnSync(
          "/bin/sh",
          ["-c", buildReaderScript().replaceAll("/output", output)],
          { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        );
        expect(run.status, run.stderr).toBe(0);
        // As a log read missed them: a function's bytecode and attributes.
        const lines = run.stdout.split("\n");
        const from = lines.findIndex((line) =>
          line.startsWith('      "bytecode": '),
        );
        expect(lines[from + 1]).toMatch(/^ {6}"custom_attributes": \[/);
        const to = lines.findIndex(
          (line, index) => index > from && line.endsWith("],"),
        );
        const missed = [...lines.slice(0, from), ...lines.slice(to + 1)].join(
          "\n",
        );
        const missedArtifact =
          /===ARTIFACT_START===\n([\s\S]*?)\n===ARTIFACT_END===/.exec(
            missed,
          )?.[1];

        expect(parseJobResults(run.stdout).artifactJson).toBe(
          readFileSync(artifactFile, "utf8").trim(),
        );
        expect(() => JSON.parse(missedArtifact ?? "") as unknown).not.toThrow();
        expect(() => parseJobResults(missed)).toThrow(IncompleteJobOutput);
      } finally {
        rmSync(output, { recursive: true, force: true });
      }
    },
  );
});

describe("job output of 256 KiB", () => {
  it.each([
    [
      "INTERNAL",
      () => detectFailureStage({ compileLog: filled("repository ") }),
    ],
    [
      "INTERNAL",
      () =>
        detectFailureStage({
          compileLog: filled("thread '<unnamed>' panicked at "),
        }),
    ],
    [
      "Could not parse commit hash from compile job logs",
      () => parseJobResults(filled("===COMMIT_HASH_START===\n")),
    ],
    [
      "Could not parse artifact from compile job logs",
      () => parseJobResults(filled("===ARTIFACT_START===\n", COMMIT_SECTION)),
    ],
    [
      "Could not parse source files from compile job logs",
      () =>
        parseJobResults(
          filled("===SOURCES_START===\n", COMMIT_SECTION + ARTIFACT_SECTION),
        ),
    ],
    [
      "Could not parse the reader's check from compile job logs",
      () =>
        parseJobResults(
          filled(
            "===READER_CHECK_START===\n",
            COMMIT_SECTION + ARTIFACT_SECTION + SOURCES_SECTION,
          ),
        ),
    ],
  ])("settles with %s within 250 ms (%#)", (expected, run) => {
    const started = performance.now();
    const outcome = outcomeOf(run);

    expect(performance.now() - started).toBeLessThan(250);
    expect(outcome).toBe(expected);
  });
});
