import { describe, expect, it } from "vitest";
import {
  detectFailureStage,
  parseJobResults,
} from "../../src/svcs/job-manager/job-output.js";

const SIZE = 256 * 1024;

/** `head`, then `unit` repeated up to SIZE. */
const filled = (unit: string, head = "") =>
  head + unit.repeat(Math.floor((SIZE - head.length) / unit.length));

const ARTIFACT_SECTION = "===ARTIFACT_START===\n{}\n===ARTIFACT_END===\n";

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

describe("parseJobResults", () => {
  it("takes the first commit hash and source listing, the listing's markers on lines of their own", () => {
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
      '{"path":"a.nr","content":"x"}',
      "===SOURCES_END===",
      "===SOURCES_START===",
      '{"path":"b.nr","content":"y"}',
      "===SOURCES_END===",
    ].join("\n");

    expect(parseJobResults(readerLog)).toEqual({
      commitHash: "first",
      artifactJson: '{"a":1}',
      sourceFiles: [{ path: "a.nr", content: "x" }],
    });
  });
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
      "Could not parse artifact from compile job logs",
      () => parseJobResults(filled("===COMMIT_HASH_START===\n")),
    ],
    [
      "Could not parse artifact from compile job logs",
      () => parseJobResults(filled("===ARTIFACT_START===\n")),
    ],
    [
      "Could not parse source files from compile job logs",
      () => parseJobResults(filled("===SOURCES_START===\n", ARTIFACT_SECTION)),
    ],
  ])("settles with %s within 250 ms (%#)", (expected, run) => {
    const started = performance.now();
    const outcome = outcomeOf(run);

    expect(performance.now() - started).toBeLessThan(250);
    expect(outcome).toBe(expected);
  });
});
