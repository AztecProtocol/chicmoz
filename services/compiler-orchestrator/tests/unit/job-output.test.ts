import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MAX_JOB_LOG_BYTES } from "../../src/svcs/job-manager/backend.js";
import {
  detectFailureStage,
  IncompleteJobOutput,
  JobOutputTooLarge,
  OUTPUT_LINE_LENGTH,
  parseJobResults,
} from "../../src/svcs/job-manager/job-output.js";
import { buildReaderScript } from "../../src/svcs/job-manager/scripts.js";

const SIZE = 256 * 1024;

/** `head`, then `unit` repeated up to SIZE. */
const filled = (unit: string, head = "") =>
  head + unit.repeat(Math.floor((SIZE - head.length) / unit.length));

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NONCE = randomBytes(16).toString("hex");
const COMMIT_SECTION = `===COMMIT_HASH_START===\n${COMMIT}\n===COMMIT_HASH_END===\n`;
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

const sha256OfLines = (lines: string[]) =>
  createHash("sha256")
    .update(lines.map((line) => `${line}\n`).join(""))
    .digest("hex");

/** The reader's check over an artifact and its source records, as the reader script computes it. */
const checkOf = (artifact: string, records: string[]) => {
  const lines = artifact.split("\n").filter((line) => line.length > 0);
  return [
    "===READER_CHECK_START===",
    String(lines.length),
    sha256OfLines(lines),
    sha256OfLines(records),
    "===READER_CHECK_END===",
  ];
};

describe("parseJobResults", () => {
  it("takes the first commit hash and source listing, the listing's markers on lines of their own", () => {
    const records = ['{"path":"a.nr","content":"x"}'];
    const readerLog = [
      "===COMMIT_HASH_START===",
      COMMIT,
      "===COMMIT_HASH_END===",
      "===COMMIT_HASH_START===",
      "f".repeat(40),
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
      commitHash: COMMIT,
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
    commit = [COMMIT],
  ) =>
    [
      "===COMMIT_HASH_START===",
      ...commit,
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
      commitHash: COMMIT,
      artifactJson: artifact,
      sourceFiles: [
        { path: "a.nr", content: "x" },
        { path: "b.nr", content: "y" },
      ],
    });
  });

  // A log store serving a finished job's log before all of it drops whole runs of lines.
  const differs = (read: number) =>
    `Read ${read} of 6 artifact lines, or the artifact or source records differ from what the reader wrote`;
  it.each([
    [
      "missing artifact lines that leave valid JSON",
      readerLog(["{", '  "a": 1', "}"]),
      differs(3),
    ],
    [
      "missing a source record",
      readerLog(undefined, records.slice(1)),
      differs(6),
    ],
    [
      "with a source record in place of another",
      readerLog(undefined, [records[0]!, records[0]!]),
      differs(6),
    ],
    [
      "with a changed artifact line",
      readerLog(artifact.replace("2", "3").split("\n")),
      differs(6),
    ],
    [
      "missing the check",
      readerLog(undefined, undefined, []),
      "Could not parse the reader's check from compile job logs",
    ],
    [
      "with the commit hash twice",
      readerLog(undefined, undefined, undefined, [COMMIT, COMMIT]),
      "Could not parse commit hash from compile job logs",
    ],
    [
      "missing the commit hash",
      readerLog(undefined, undefined, undefined, []),
      "Could not parse commit hash from compile job logs",
    ],
  ])("refuses a read %s as incomplete", (_, log, message) => {
    expect(() => parseJobResults(log)).toThrow(
      new IncompleteJobOutput(message),
    );
    expect(() => parseJobResults(log)).toThrow(IncompleteJobOutput);
  });

  /**
   * The reader script's output over a job output directory `setup` fills, run
   * by the host's /bin/sh, gzip, base64 and sha256sum, as a log store returns
   * it.
   */
  const readerOutput = (setup: (output: string) => void) => {
    const output = mkdtempSync(join(tmpdir(), "reader-output-"));
    try {
      mkdirSync(join(output, "artifact"));
      mkdirSync(join(output, "source"));
      writeFileSync(join(output, "commit_hash"), `${COMMIT}\n`);
      setup(output);
      // The script reads the job's fixed /output mount.
      const run = spawnSync(
        "/bin/sh",
        ["-c", buildReaderScript().replaceAll("/output", output)],
        {
          env: { ...process.env, READER_NONCE: NONCE },
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      expect(run.status, run.stderr.toString()).toBe(0);
      return storeRead(run.stdout);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  };

  it.skipIf(process.platform !== "linux")(
    "returns a real read, decoding bytes that are not UTF-8 with replacement characters",
    () => {
      const stdout = readerOutput((output) => {
        writeFileSync(
          join(output, "artifact", "artifact.json"),
          '{\n  "name": "Café"\n}\n',
        );
        writeFileSync(join(output, "source", "Nargo.toml"), "[package]\n");
        mkdirSync(join(output, "licences"));
        // A Latin-1 copyright sign.
        writeFileSync(
          join(output, "licences", "LICENSE"),
          Buffer.from([0xa9, 0x20, 0x41, 0x0a]),
        );
      });

      expect(parseJobResults(stdout, NONCE)).toEqual({
        commitHash: COMMIT,
        artifactJson: '{\n  "name": "Café"\n}',
        sourceFiles: [
          { path: "Nargo.toml", content: "[package]\n" },
          {
            path: "__repo_root__/LICENSE",
            content: `${String.fromCodePoint(0xfffd)} A\n`,
          },
        ],
      });
    },
  );

  const explorerShowcase = fileURLToPath(
    new URL(
      "../../../event-cannon/src/contract-projects/ExplorerShowcase/target/explorer_showcase-ExplorerShowcase.json",
      import.meta.url,
    ),
  );
  // Over 256 KiB on one line once listed: ASCII, 4-byte characters and CRLF.
  const longSource = `${"fn f() {} // ascii 😀𝄞\r\n".repeat(12_000)}`;

  /** The real reader's output over ExplorerShowcase, which has a 195 KiB line, and a long source file. */
  const longLinesOutput = () =>
    readerOutput((output) => {
      copyFileSync(explorerShowcase, join(output, "artifact", "artifact.json"));
      writeFileSync(join(output, "source", "Nargo.toml"), "[package]\n");
      writeFileSync(join(output, "source", "long.nr"), longSource);
    });

  it.skipIf(process.platform !== "linux")(
    "returns a real read of lines longer than a log store's whole",
    () => {
      expect(Buffer.byteLength(longSource)).toBeGreaterThan(256 * 1024);

      // The hash covers the files' bytes; the artifact is published trimmed.
      expect(parseJobResults(longLinesOutput(), NONCE)).toEqual({
        commitHash: COMMIT,
        artifactJson: readFileSync(explorerShowcase, "utf8").trim(),
        sourceFiles: [
          { path: "Nargo.toml", content: "[package]\n" },
          { path: "long.nr", content: longSource },
        ],
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "refuses a real read missing one line of the artifact, as incomplete",
    () => {
      const lines = longLinesOutput().split("\n");
      const start = lines.indexOf(`===ARTIFACT_GZIP_BASE64_START:${NONCE}===`);
      expect(lines[start + 2]).toHaveLength(OUTPUT_LINE_LENGTH);
      lines.splice(start + 2, 1);

      expect(() => parseJobResults(lines.join("\n"), NONCE)).toThrow(
        IncompleteJobOutput,
      );
    },
  );
});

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

describe("parseJobResults of gzipped output", () => {
  const sha256 = (bytes: Buffer) =>
    createHash("sha256").update(bytes).digest("hex");
  /** `bytes` gzipped, then `after`, in the reader's base64 lines. */
  const base64Lines = (bytes: Buffer, after = Buffer.alloc(0)) =>
    Buffer.concat([gzipSync(bytes), after])
      .toString("base64")
      .match(new RegExp(`.{1,${OUTPUT_LINE_LENGTH}}`, "g")) ?? [];

  // Random bytes do not compress, so the artifact spans several lines.
  const artifact = randomBytes(3 * OUTPUT_LINE_LENGTH);
  const listing = Buffer.from('{"path":"a.nr","content":"x"}\n');

  /** The gzipped reader's output, its sections passed through `edit` first. */
  const readerLog = (
    edit: (sections: {
      artifact: string[];
      sources: string[];
      check: string[];
    }) => void = () => undefined,
    files = { artifact, listing },
  ) => {
    const sections = {
      artifact: base64Lines(files.artifact),
      sources: base64Lines(files.listing),
      check: [
        `artifact ${sha256(files.artifact)} ${files.artifact.length}`,
        `sources ${sha256(files.listing)} ${files.listing.length}`,
      ],
    };
    edit(sections);
    return [
      COMMIT_SECTION.trimEnd(),
      "===ARTIFACT_GZIP_BASE64_START===",
      ...sections.artifact,
      "===ARTIFACT_GZIP_BASE64_END===",
      "===SOURCES_GZIP_BASE64_START===",
      ...sections.sources,
      "===SOURCES_GZIP_BASE64_END===",
      "===READER_CHECK_START===",
      ...sections.check,
      "===READER_CHECK_END===",
    ].join("\n");
  };

  it("returns a read that matches the reader's check, skipping a stray line", () => {
    const log = readerLog(({ artifact: lines }) => {
      lines.splice(1, 0, "sh: a line the reader wrote to stderr");
    });

    expect(parseJobResults(log)).toEqual({
      commitHash: COMMIT,
      artifactJson: artifact.toString("utf8").trim(),
      sourceFiles: [{ path: "a.nr", content: "x" }],
    });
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
      "with a marker inside a section",
      readerLog(({ artifact: lines }) =>
        lines.splice(1, 0, "===SOURCES_GZIP_BASE64_START==="),
      ),
    ],
    ["missing a hash of the check", readerLog(({ check }) => check.pop())],
    [
      "whose bytes differ from the check",
      readerLog(({ check }) => {
        check[0] = `artifact ${"0".repeat(64)} ${artifact.length}`;
      }),
    ],
    [
      // Read by size alone, the repeated line would make it too large.
      "whose check lost the artifact's line and repeated the sources'",
      readerLog(
        ({ check }) => {
          check[0] = check[1] ?? "";
        },
        {
          artifact,
          listing: Buffer.from(
            `{"path":"a.nr","content":"${"x".repeat(MAX_JOB_LOG_BYTES / 2)}"}\n`,
          ),
        },
      ),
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
      "with a third line in the check",
      readerLog(({ check }) => check.push(check[0] ?? "")),
    ],
    [
      // A log path that repeats a line can inflate past the bound before
      // gzip's own check: the stated size, not the bound, catches it.
      "with a line repeated, inflating past the bound",
      readerLog(({ artifact: lines }) => lines.splice(1, 0, lines[1] ?? ""), {
        artifact: Buffer.alloc(14 * 1024 * 1024, "A"),
        listing,
      }),
    ],
    [
      "whose gzipped block is malformed, before a complete block of the earlier reader",
      `${readerLog(({ artifact: lines }) => lines.splice(1, 1)).split("\n===READER_CHECK_START===")[0]}
===ARTIFACT_START===
{}
===ARTIFACT_END===
===SOURCES_START===
===SOURCES_END===
${checkOf("{}", []).join("\n")}`,
    ],
  ])("refuses a read %s as incomplete", (_, log) => {
    expect(() => parseJobResults(log)).toThrow(IncompleteJobOutput);
  });

  it("refuses padding before the last line by its shape, before inflating", () => {
    expect(() =>
      parseJobResults(
        readerLog(({ artifact: lines }) => {
          lines[0] = `${lines[0]?.slice(0, -1) ?? ""}=`;
        }),
      ),
    ).toThrow(
      new IncompleteJobOutput(
        "The artifact lines in compile job logs are not as the reader wrote them",
      ),
    );
  });

  it("reads the earlier reader's block past a gzip marker that does not end at a newline", () => {
    expect(
      parseJobResults(
        `${COMMIT_SECTION}x\r===ARTIFACT_GZIP_BASE64_START===\r\n${ARTIFACT_SECTION}${SOURCES_SECTION}${checkOf("{}", []).join("\n")}`,
      ),
    ).toMatchObject({ artifactJson: "{}", sourceFiles: [] });
  });

  it("would read the complete block of the earlier reader on its own", () => {
    // What the malformed-block case above must not fall back to.
    expect(
      parseJobResults(
        `${COMMIT_SECTION}${ARTIFACT_SECTION}${SOURCES_SECTION}${checkOf("{}", []).join("\n")}`,
      ),
    ).toMatchObject({ artifactJson: "{}", sourceFiles: [] });
  });

  it("refuses source records over the bound once escaped for parsing, as too large", () => {
    // Each control character is six characters escaped.
    const content = "\u0001".repeat(MAX_JOB_LOG_BYTES / 5);
    const log = readerLog(undefined, {
      artifact,
      listing: Buffer.from(`{"path":"a.nr","content":"${content}"}\n`),
    });

    expect(() => parseJobResults(log)).toThrow(JobOutputTooLarge);
  });

  it("refuses a file the reader states is 10 GB, as too large", () => {
    const log = readerLog(({ check }) => {
      check[0] = `artifact ${sha256(artifact)} ${10 ** 10}`;
    });

    expect(() => parseJobResults(log)).toThrow(JobOutputTooLarge);
  });

  it.each([
    ["once escaped", "\u0001".repeat(MAX_JOB_LOG_BYTES / 5)],
    // Half the bound in characters, over it in UTF-8 bytes.
    ["in UTF-8 bytes", "ж".repeat(MAX_JOB_LOG_BYTES / 2 + 1)],
  ])(
    "refuses records of the earlier reader over the bound %s, as too large",
    (_, content) => {
      const records = [`{"path":"a.nr","content":"${content}"}`];
      // The earlier reader hashed the ASCII characters only.
      const ascii = records.map((record) => record.replace(/\P{ASCII}/gu, ""));
      const log = `${COMMIT_SECTION}${ARTIFACT_SECTION}===SOURCES_START===\n${records.join("\n")}\n===SOURCES_END===\n${checkOf("{}", ascii).join("\n")}`;

      expect(() => parseJobResults(log)).toThrow(JobOutputTooLarge);
    },
  );

  it.each([
    ["an artifact", MAX_JOB_LOG_BYTES + 1, 0],
    [
      "an artifact and source records together",
      MAX_JOB_LOG_BYTES / 2,
      MAX_JOB_LOG_BYTES / 2 + 1,
    ],
  ])(
    "refuses %s over the bound once decompressed, as too large",
    (_, artifactBytes, listingBytes) => {
      const log = readerLog(undefined, {
        artifact: Buffer.alloc(artifactBytes),
        listing: Buffer.alloc(listingBytes),
      });

      expect(() => parseJobResults(log)).toThrow(JobOutputTooLarge);
    },
  );
});

describe("parseJobResults of a reader whose markers carry the job's nonce", () => {
  const sha256 = (bytes: Buffer) =>
    createHash("sha256").update(bytes).digest("hex");
  const base64Lines = (bytes: Buffer) =>
    gzipSync(bytes)
      .toString("base64")
      .match(new RegExp(`.{1,${OUTPUT_LINE_LENGTH}}`, "g")) ?? [];
  const listing = Buffer.from('{"path":"a.nr","content":"x"}\n');

  /** The reader's output of `artifact`, its markers carrying `nonce`, or none when undefined. */
  const block = (artifact: string, nonce?: string) => {
    const marker = (name: string) =>
      nonce === undefined ? `===${name}===` : `===${name}:${nonce}===`;
    const bytes = Buffer.from(artifact);
    return [
      marker("COMMIT_HASH_START"),
      COMMIT,
      marker("COMMIT_HASH_END"),
      marker("ARTIFACT_GZIP_BASE64_START"),
      ...base64Lines(bytes),
      marker("ARTIFACT_GZIP_BASE64_END"),
      marker("SOURCES_GZIP_BASE64_START"),
      ...base64Lines(listing),
      marker("SOURCES_GZIP_BASE64_END"),
      marker("READER_CHECK_START"),
      `artifact ${sha256(bytes)} ${bytes.length}`,
      `sources ${sha256(listing)} ${listing.length}`,
      marker("READER_CHECK_END"),
    ];
  };
  const others = [
    ...block('{"block":"unmarked"}'),
    ...block('{"block":"other"}', randomBytes(16).toString("hex")),
  ];

  it("reads the block carrying the nonce, skipping other complete blocks and marker lines around and inside it", () => {
    const own = block('{"block":"own"}', NONCE);
    // Inside its commit and artifact sections, and between two of its sections.
    own.splice(4, 0, "===READER_CHECK_END===");
    own.splice(1, 0, "===COMMIT_HASH_END===");
    own.splice(
      own.indexOf(`===SOURCES_GZIP_BASE64_START:${NONCE}===`),
      0,
      ...others.filter((line) => line.startsWith("===")),
    );

    expect(
      parseJobResults([...others, ...own, ...others].join("\n"), NONCE),
    ).toEqual({
      commitHash: COMMIT,
      artifactJson: '{"block":"own"}',
      sourceFiles: [{ path: "a.nr", content: "x" }],
    });
  });

  it.each([
    ["has not arrived", []],
    ["lacks its last part", block('{"block":"own"}', NONCE).slice(0, -1)],
    [
      "holds a second commit line",
      block('{"block":"own"}', NONCE).toSpliced(1, 0, COMMIT),
    ],
    [
      "holds one of its markers out of order",
      block('{"block":"own"}', NONCE).toSpliced(
        4,
        0,
        `===SOURCES_GZIP_BASE64_START:${NONCE}===`,
      ),
    ],
  ])(
    "waits, rather than read another complete block, while the block carrying the nonce %s",
    (_, own) => {
      expect(() =>
        parseJobResults([...others, ...own].join("\n"), NONCE),
      ).toThrow(IncompleteJobOutput);
    },
  );

  it("reads a job without a nonce by the earlier markers alone", () => {
    expect(
      parseJobResults(
        [
          ...block('{"block":"unmarked"}'),
          ...block('{"block":"other"}', NONCE),
        ].join("\n"),
      ).artifactJson,
    ).toBe('{"block":"unmarked"}');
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
    [
      "The artifact lines in compile job logs are not as the reader wrote them",
      () =>
        parseJobResults(
          filled(
            "QUJD\n",
            `${COMMIT_SECTION}===ARTIFACT_GZIP_BASE64_START===\n`,
          ),
        ),
    ],
    [
      "Could not parse the reader's check from compile job logs",
      () =>
        parseJobResults(
          `${filled(
            "a\n",
            `${COMMIT_SECTION + ARTIFACT_SECTION + SOURCES_SECTION}===READER_CHECK_START===\n`,
          )}===READER_CHECK_END===\n`,
        ),
    ],
  ])("settles with %s within 250 ms (%#)", (expected, run) => {
    const started = performance.now();
    const outcome = outcomeOf(run);

    expect(performance.now() - started).toBeLessThan(250);
    expect(outcome).toBe(expected);
  });
});
