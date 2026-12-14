import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { MAX_JOB_OUTPUT_BYTES } from "../../src/svcs/job-manager/backend.js";
import {
  buildReaderScript,
  OUTPUT_LINE_LENGTH,
  parseArtifactLog,
} from "../../src/svcs/job-manager/backends/k8s-output.js";
import {
  detectFailureStage,
  JobOutputTooLarge,
  queueCancelOutput,
} from "../../src/svcs/job-manager/job-output.js";
import { base64Lines, readerBlock } from "./reader-output.js";

const zlib = vi.hoisted(() => ({ gunzipSync: vi.fn() }));
vi.mock("zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zlib")>();
  zlib.gunzipSync.mockImplementation(actual.gunzipSync);
  return { ...actual, gunzipSync: zlib.gunzipSync };
});

const SIZE = 256 * 1024;

/** `head`, then `unit` repeated up to SIZE. */
const filled = (unit: string, head = "") =>
  head + unit.repeat(Math.floor((SIZE - head.length) / unit.length));

const NONCE = randomBytes(16).toString("hex");
const marker = (name: string, nonce = NONCE) => `===${name}:${nonce}===`;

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
    [
      "a commit no branch or tag holds",
      "CHECKOUT",
      "===STAGE:CLONE===\nCommit 0123456789abcdef0123456789abcdef01234567 is not on a branch or tag of the repository",
    ],
  ])("reads %s as %s", (_, stage, compileLog) => {
    expect(detectFailureStage({ compileLog })).toBe(stage);
  });

  it.each([
    ["no log", undefined],
    ["a log that reads as a compile failure", "===STAGE:COMPILE===\nnargo"],
    [
      "a log that reads as an image pull failure",
      "===STAGE:COMPILE===\nCannotPullContainerError",
    ],
  ])(
    "reads exit code 75 as INTERNAL over the log and the fallback, with %s",
    (_, compileLog) => {
      expect(
        detectFailureStage({
          exitCode: 75,
          compileLog,
          fallbackStage: "COMPILE",
        }),
      ).toBe("INTERNAL");
    },
  );

  it("reads a job cancelled while it waited to run as INTERNAL over a timeout, a platform stop and its log", () => {
    expect(
      detectFailureStage({
        cancelledWhileWaiting: true,
        reason: "timeout",
        platformStopped: true,
        compileLog: "===STAGE:COMPILE===\nCannotPullContainerError",
      }),
    ).toBe("INTERNAL");
  });
});

describe("queueCancelOutput", () => {
  it.each([
    [1800, "30 minutes"],
    [60, "1 minute"],
    [90, "90 seconds"],
    [1, "1 second"],
  ])("states a wait of %i s as %s", (seconds, wait) => {
    expect(queueCancelOutput(seconds)).toBe(
      `The compile job was cancelled after waiting ${wait} to run. Please try again later.`,
    );
  });
});

/** Runs `read`, which must throw, and not as too large: a read the parser refuses. */
const expectRefused = (read: () => unknown) => {
  let error: unknown;
  try {
    read();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(JobOutputTooLarge);
};

/** A log store's read of `output`: a line over 16 KiB becomes several events, each decoded as UTF-8 with replacement characters. */
const storeRead = (output: Buffer): string => {
  const events: string[] = [];
  for (let at = 0; at < output.length; ) {
    const end = output.indexOf(0x0a, at);
    const to = end === -1 ? output.length : end;
    do {
      const cut = Math.min(at + 16 * 1024, to);
      events.push(output.subarray(at, cut).toString("utf8"));
      at = cut;
    } while (at < to);
    at = to + 1;
  }
  return events.join("\n");
};

describe("parseArtifactLog", () => {
  // Random bytes do not compress, so the artifact spans several lines.
  const artifact = randomBytes(3 * OUTPUT_LINE_LENGTH);
  const readerLog = (
    edit?: Parameters<typeof readerBlock>[2],
    bytes = artifact,
  ) => readerBlock(bytes, NONCE, edit).join("\n");

  it("returns the artifact's bytes when they match the reader's check, skipping a stray line", () => {
    const log = readerLog(({ artifact: lines }) => {
      lines.splice(1, 0, "sh: a line the reader wrote to stderr");
    });

    expect(parseArtifactLog(log, NONCE)).toEqual(artifact);
  });

  it.each([
    [
      "missing a line of the artifact",
      readerLog(({ artifact: lines }) => lines.splice(1, 1)),
    ],
    [
      "missing the artifact's last line",
      readerLog(({ artifact: lines }) => lines.pop()),
    ],
    [
      "with a stray line shaped as base64",
      readerLog(({ artifact: lines }) => lines.splice(1, 0, "INFO")),
    ],
    [
      "with one of its markers inside a section",
      readerLog(({ artifact: lines }) =>
        lines.splice(1, 0, marker("READER_CHECK_START")),
      ),
    ],
    ["missing its check", readerLog(({ check }) => check.pop())],
    [
      "whose bytes differ from the check",
      readerLog(({ check }) => {
        check[0] = `artifact ${"0".repeat(64)} ${artifact.length}`;
      }),
    ],
    [
      "with lines joined into one longer than the reader prints",
      readerLog(({ artifact: lines }) => {
        const last = lines.pop() ?? "";
        lines.push(`${lines.pop() ?? ""}${last}`);
      }),
    ],
    [
      "with an empty section",
      readerLog(({ artifact: lines }) => lines.splice(0)),
    ],
    [
      "with a second gzip member after the artifact's",
      readerLog(({ artifact: lines }) => {
        lines.splice(
          0,
          lines.length,
          ...base64Lines(artifact, gzipSync(Buffer.alloc(0))),
        );
      }),
    ],
    [
      "with a second line in the check",
      readerLog(({ check }) => check.push(check[0] ?? "")),
    ],
    [
      // A log path that repeats a line can inflate past the bound before
      // gzip's own check: the stated size, not the bound, catches it.
      "with a line repeated, inflating past the bound",
      readerLog(
        ({ artifact: lines }) => lines.splice(1, 0, lines[1] ?? ""),
        Buffer.alloc(14 * 1024 * 1024, "A"),
      ),
    ],
  ])("refuses a read %s", (_, log) => {
    expectRefused(() => parseArtifactLog(log, NONCE));
  });

  it("inflates no further than the size the reader stated", () => {
    zlib.gunzipSync.mockClear();

    expect(parseArtifactLog(readerLog(), NONCE)).toEqual(artifact);
    expect(zlib.gunzipSync).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({ maxOutputLength: artifact.length }),
    );
  });

  it("refuses padding before the last line by its shape, before inflating", () => {
    expect(() =>
      parseArtifactLog(
        readerLog(({ artifact: lines }) => {
          lines[0] = `${lines[0]?.slice(0, -1) ?? ""}=`;
        }),
        NONCE,
      ),
    ).toThrow(
      new Error(
        "The artifact lines in the reader log are not as the reader wrote them",
      ),
    );
  });

  it.each([
    [
      "states it is 10 GB",
      readerLog(({ check }) => {
        check[0] = `${check[0]?.split(" ").slice(0, 2).join(" ")} ${10 ** 10}`;
      }),
    ],
    [
      "is over the bound once decompressed",
      readerLog(undefined, Buffer.alloc(MAX_JOB_OUTPUT_BYTES + 1)),
    ],
  ])("refuses an artifact that %s, as too large", (_, log) => {
    expect(() => parseArtifactLog(log, NONCE)).toThrow(JobOutputTooLarge);
  });
});

describe("parseArtifactLog of a log holding other blocks", () => {
  const block = (artifact: string, nonce: string) =>
    readerBlock(Buffer.from(artifact), nonce);
  /** Complete blocks whose markers carry no value or another job's. */
  const others = [
    ...block('{"block":"unmarked"}', NONCE).map((line) =>
      line.replace(`:${NONCE}===`, "==="),
    ),
    ...block('{"block":"other"}', randomBytes(16).toString("hex")),
  ];

  it("reads the block carrying the nonce, skipping other complete blocks and marker lines around and inside it", () => {
    const own = block('{"block":"own"}', NONCE);
    // Inside its artifact section, and between two of its sections.
    own.splice(1, 0, "===READER_CHECK_END===");
    own.splice(
      own.indexOf(marker("READER_CHECK_START")),
      0,
      ...others.filter((line) => line.startsWith("===")),
    );

    expect(
      parseArtifactLog([...others, ...own, ...others].join("\n"), NONCE),
    ).toEqual(Buffer.from('{"block":"own"}'));
  });

  it.each([
    ["has not arrived", []],
    ["lacks its last part", block('{"block":"own"}', NONCE).slice(0, -1)],
    [
      "holds one of its markers out of order",
      block('{"block":"own"}', NONCE).toSpliced(
        1,
        0,
        marker("READER_CHECK_END"),
      ),
    ],
  ])(
    "refuses, rather than read another complete block, a log whose block carrying the nonce %s",
    (_, own) => {
      expectRefused(() =>
        parseArtifactLog([...others, ...own].join("\n"), NONCE),
      );
    },
  );
});

// The host's /bin/sh, gzip, base64 and sha256sum, as a log store returns their output.
describe.skipIf(process.platform !== "linux")("reader script", () => {
  const explorerShowcase = fileURLToPath(
    new URL(
      "../../../event-cannon/src/contract-projects/ExplorerShowcase/target/explorer_showcase-ExplorerShowcase.json",
      import.meta.url,
    ),
  );

  /**
   * The reader's run over a job output directory, laid out by `setup` under
   * a temporary directory that stands for the job's fixed /output mount.
   */
  const runReader = (setup: (root: string) => string) => {
    const root = mkdtempSync(join(tmpdir(), "reader-output-"));
    try {
      const output = setup(root);
      return spawnSync(
        "/bin/sh",
        ["-c", buildReaderScript().replaceAll("/output", output)],
        {
          env: { ...process.env, READER_NONCE: NONCE },
          maxBuffer: 64 * 1024 * 1024,
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const showcaseOutput = (root: string) => {
    mkdirSync(join(root, "artifact"));
    copyFileSync(explorerShowcase, join(root, "artifact", "artifact.json"));
    return root;
  };

  it("prints ExplorerShowcase, which has a 195 KiB line, so that its exact bytes are read back", () => {
    const run = runReader(showcaseOutput);

    expect(run.status, run.stderr.toString()).toBe(0);
    expect(parseArtifactLog(storeRead(run.stdout), NONCE)).toEqual(
      readFileSync(explorerShowcase),
    );
  });

  it("prints an output that is refused when read back without one line of the artifact", () => {
    const lines = storeRead(runReader(showcaseOutput).stdout).split("\n");
    const start = lines.indexOf(marker("ARTIFACT_GZIP_BASE64_START"));
    expect(lines[start + 2]).toHaveLength(OUTPUT_LINE_LENGTH);
    lines.splice(start + 2, 1);

    expectRefused(() => parseArtifactLog(lines.join("\n"), NONCE));
  });

  it.each([
    [
      "the artifact file",
      (root: string) => {
        mkdirSync(join(root, "artifact"));
        writeFileSync(join(root, "elsewhere.json"), "{}");
        symlinkSync("../elsewhere.json", join(root, "artifact/artifact.json"));
        return root;
      },
    ],
    [
      "the output directory",
      (root: string) => {
        mkdirSync(join(root, "real"));
        showcaseOutput(join(root, "real"));
        symlinkSync("real", join(root, "linked"));
        return join(root, "linked");
      },
    ],
  ])("refuses an artifact reached through a link to %s", (_, setup) => {
    const run = runReader(setup);

    expect(run.status).toBe(1);
    expect(run.stdout.toString()).toBe("NO_ARTIFACT_FOUND\n");
  });
});

describe("job output of 256 KiB", () => {
  const start = marker("ARTIFACT_GZIP_BASE64_START");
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
      "Could not find the artifact in the reader log",
      () => parseArtifactLog(filled(`${start}x\n`), NONCE),
    ],
    [
      "The artifact lines in the reader log are not as the reader wrote them",
      () => parseArtifactLog(filled("QUJD\n", `${start}\n`), NONCE),
    ],
    [
      "Could not parse the reader's check from the reader log",
      () =>
        parseArtifactLog(
          filled(
            "a\n",
            `${start}\nQUJD\n${marker("ARTIFACT_GZIP_BASE64_END")}\n${marker("READER_CHECK_START")}\n`,
          ),
          NONCE,
        ),
    ],
  ])("settles with %s within 250 ms (%#)", (expected, run) => {
    const started = performance.now();
    const outcome = outcomeOf(run);

    expect(performance.now() - started).toBeLessThan(250);
    expect(outcome).toBe(expected);
  });
});
