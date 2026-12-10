import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MAX_JOB_LOG_BYTES } from "../../src/svcs/job-manager/backend.js";
import { JobOutputTooLarge } from "../../src/svcs/job-manager/job-output.js";
import {
  CommitUnavailable,
  listSourcesAt,
  SourceListingRefused,
} from "../../src/svcs/job-manager/source-listing.js";

const mocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  spawn: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({ logger: mocks.logger }));
// Spied, not replaced: only real git shows modes, tree order and its own errors.
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  mocks.spawn.mockImplementation(actual.spawn);
  return { ...actual, spawn: mocks.spawn };
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@localhost",
};

const remote = mkdtempSync(join(tmpdir(), "listing-remote-"));
afterAll(() => rmSync(remote, { recursive: true, force: true }));

const git = (args: string[], input?: string | Buffer): string => {
  const run = spawnSync("git", args, {
    cwd: remote,
    env: GIT_ENV,
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(run.status, run.stderr.toString()).toBe(0);
  return run.stdout.toString().trim();
};
git(["init", "--quiet", "--bare"]);

type Entry = {
  path: string;
  content?: string | Buffer;
  /** 100644 by default; 120000 for a link, whose content is its target; 160000 for a submodule. */
  mode?: string;
  oid?: string;
};

/** Writes `entries` as nested trees, whatever their names hold, and returns the root tree's id. */
const writeTree = (entries: Entry[]): string => {
  const lines: string[] = [];
  const directories = new Map<string, Entry[]>();
  for (const entry of entries) {
    const slash = entry.path.indexOf("/");
    if (slash === -1) {
      const mode = entry.mode ?? "100644";
      const oid =
        entry.oid ?? git(["hash-object", "-w", "--stdin"], entry.content ?? "");
      lines.push(
        `${mode} ${mode === "160000" ? "commit" : "blob"} ${oid}\t${entry.path}`,
      );
    } else {
      const name = entry.path.slice(0, slash);
      directories.set(name, [
        ...(directories.get(name) ?? []),
        { ...entry, path: entry.path.slice(slash + 1) },
      ]);
    }
  }
  for (const [name, nested] of directories) {
    lines.push(`040000 tree ${writeTree(nested)}\t${name}`);
  }
  return git(
    ["mktree", "-z", "--missing"],
    lines.map((line) => `${line}\0`).join(""),
  );
};

/** A commit of `entries` on a branch of its own, so the remote serves it. */
const commit = (entries: Entry[]): string => {
  const sha = git(["commit-tree", writeTree(entries), "-m", "source"]);
  git(["update-ref", `refs/heads/${randomUUID()}`, sha]);
  return sha;
};

const list = (
  commitHash: string,
  subPath?: string,
  budgetBytes = MAX_JOB_LOG_BYTES,
) =>
  listSourcesAt({
    githubUrl: `file://${remote}`,
    commitHash,
    subPath,
    budgetBytes,
    signal: new AbortController().signal,
  });

const pathsOf = (files: { path: string }[]) => files.map(({ path }) => path);

// Quotes, backslashes, line breaks, control characters and bytes that are not
// valid UTF-8: the bytes an escaping step can get wrong.
const awkward = (text: string) =>
  Buffer.concat([
    Buffer.from(`${text} "a\\"b\\\\c" \\n\r\n\t\u0000\u0001\u001b\u007f\n`),
    Buffer.from([0xff, 0xc3, 0x28, 0x80]),
    Buffer.from(` "\\\n\n\\`),
  ]);
// Over 256 KiB: ASCII, 4-byte characters and CRLF.
const longSource = "fn f() {} // ascii 😀𝄞\r\n".repeat(12_000);

describe("source listing from git objects", () => {
  it("lists the same files, in the same order and bytes, as the job's reader did", async () => {
    const sha = commit([
      { path: "LICENSE", content: awkward("Licence") },
      { path: "LICENSE.MIT (English)", content: "MIT" },
      { path: "LICENSE.\u0001", content: "skipped, as the reader skipped it" },
      { path: "README.md", content: "not listed" },
      { path: "contracts/other/main.nr", content: "outside the sub-path" },
      {
        path: "contracts/token/Nargo.toml",
        content: '[package]\nname = "token"\n',
      },
      { path: "contracts/token/src/main.nr", content: awkward("fn main() {}") },
      { path: "contracts/token/src/empty.nr", content: "", mode: "100755" },
      {
        // Not ASCII controls, though [[:cntrl:]] matches them in a UTF-8 locale.
        path: "contracts/token/src/next\u0085line\u2028separator.nr",
        content: "x",
      },
      {
        path: "contracts/token/examples/café (v2)/main.nr",
        content: longSource,
      },
    ]);

    expect(await list(sha, "contracts/token")).toEqual([
      { path: "Nargo.toml", content: '[package]\nname = "token"\n' },
      { path: "examples/café (v2)/main.nr", content: longSource },
      { path: "src/empty.nr", content: "" },
      {
        path: "src/main.nr",
        content: awkward("fn main() {}").toString("utf8"),
      },
      { path: "src/next\u0085line\u2028separator.nr", content: "x" },
      {
        path: "__repo_root__/LICENSE",
        content: awkward("Licence").toString("utf8"),
      },
      { path: "__repo_root__/LICENSE.MIT (English)", content: "MIT" },
    ]);
  });

  it("never lists a link to a file, a link to a directory, or a submodule", async () => {
    const sha = commit([
      { path: "Nargo.toml", content: "[package]\n" },
      { path: "lib/lib.nr", content: "fn lib() {}" },
      { path: "src/main.nr", content: "fn main() {}" },
      { path: "src/link.nr", content: "main.nr", mode: "120000" },
      { path: "src/lib.nr", content: "../lib", mode: "120000" },
      { path: "vendor/dep.nr", oid: "1".repeat(40), mode: "160000" },
      { path: "LICENSE", content: "lib/lib.nr", mode: "120000" },
    ]);

    expect(pathsOf(await list(sha))).toEqual([
      "Nargo.toml",
      "lib/lib.nr",
      "src/main.nr",
    ]);
  });

  it("skips target/ beside an entry named Nargo.toml of any type, as the job's cleanup does, and keeps src/target/mod.nr", async () => {
    const sha = commit([
      { path: "Nargo.toml" },
      { path: "target/stale.nr" },
      { path: "src/main.nr" },
      { path: "src/target/mod.nr" },
      { path: "member/Nargo.toml" },
      { path: "member/target/stale.nr" },
      { path: "folder/Nargo.toml/notes.txt" },
      { path: "folder/target/stale.nr" },
      {
        path: "linked/Nargo.toml",
        content: "../member/Nargo.toml",
        mode: "120000",
      },
      { path: "linked/target/stale.nr" },
      { path: "plain/target/kept.nr" },
    ]);

    expect(pathsOf(await list(sha))).toEqual([
      "Nargo.toml",
      "member/Nargo.toml",
      "plain/target/kept.nr",
      "src/main.nr",
      "src/target/mod.nr",
    ]);
  });

  it.each([
    ["a line break", "src/a\nb.nr"],
    ["a double quote", 'src/a"b.nr'],
    ["a backslash", "src/a\\b.nr"],
    ["a delete character", "src/a\u007fb.nr"],
  ])("refuses a source whose path holds %s", async (_, name) => {
    const sha = commit([{ path: "Nargo.toml" }, { path: name }]);

    await expect(list(sha)).rejects.toThrow(SourceListingRefused);
  });

  it("refuses sources over the budget from the tree's sizes, reading no file", async () => {
    const sha = commit([{ path: "Nargo.toml", content: "x".repeat(1000) }]);
    const gitCommands = () =>
      mocks.spawn.mock.calls.map(([, args]) => (args as string[])[0]);
    mocks.spawn.mockClear();

    // Its 10-byte path, 1000 bytes and 64 for its framing.
    await expect(list(sha, undefined, 1073)).rejects.toThrow(JobOutputTooLarge);
    expect(gitCommands()).not.toContain("cat-file");
    await expect(list(sha, undefined, 1074)).resolves.toHaveLength(1);
    expect(gitCommands()).toContain("cat-file");
  });

  it("refuses a tree too large to list before reading it whole", async () => {
    const blob = git(["hash-object", "-w", "--stdin"], "");
    const sha = commit([
      { path: "Nargo.toml" },
      ...Array.from({ length: 20_000 }, (_, at) => ({
        path: `${"f".repeat(200)}${at}.txt`,
        oid: blob,
      })),
    ]);

    await expect(list(sha)).rejects.toThrow(
      new SourceListingRefused(
        "The repository's tree holds too many files to list its sources.",
      ),
    );
  });

  it("raises CommitUnavailable for a commit the remote does not serve, and a plain error when the remote is unreachable", async () => {
    await expect(list("0".repeat(40))).rejects.toThrow(CommitUnavailable);

    const unreachable: unknown = await listSourcesAt({
      githubUrl: `file://${join(tmpdir(), randomUUID())}`,
      commitHash: "0".repeat(40),
      budgetBytes: MAX_JOB_LOG_BYTES,
      signal: new AbortController().signal,
    }).catch((error: unknown) => error);
    expect(unreachable).toBeInstanceOf(Error);
    expect(unreachable).not.toBeInstanceOf(CommitUnavailable);
    expect(unreachable).not.toBeInstanceOf(SourceListingRefused);
  });

  it("stops a fetch and the helper holding its pipes when the signal aborts", async () => {
    const realGit = spawnSync("sh", ["-c", "command -v git"])
      .stdout.toString()
      .trim();
    const bin = mkdtempSync(join(tmpdir(), "listing-bin-"));
    const pidFile = join(bin, "helper.pid");
    // A fetch whose helper inherits the pipes and outlives git, as git's own
    // transport helper can.
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = fetch ]; then sleep 600 & echo $! > "${pidFile}"; wait; fi\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const helperPid = () =>
      existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    try {
      const controller = new AbortController();
      const listing = listSourcesAt({
        githubUrl: remote,
        commitHash: "0".repeat(40),
        budgetBytes: MAX_JOB_LOG_BYTES,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(helperPid()).toBeGreaterThan(0));
      controller.abort(new Error("drain ended"));

      await expect(listing).rejects.toThrow("drain ended");
      await vi.waitFor(
        () => expect(() => process.kill(helperPid(), 0)).toThrow(),
        { timeout: 5_000 },
      );
    } finally {
      vi.unstubAllEnvs();
      // Never 0 or less: that would signal this process's own group.
      const pid = helperPid();
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(bin, { recursive: true, force: true });
    }
  }, 15_000);
});

// Read-only network: GitHub must serve a commit no branch or tag points at by
// its id, which no local remote shows.
describe.skipIf(!process.env.GITHUB_FETCH_TEST)(
  "source listing of a commit fetched from GitHub",
  () => {
    it("lists a commit of this repository behind its branch tips as recorded", async () => {
      const files = await listSourcesAt({
        githubUrl: "https://github.com/AztecProtocol/chicmoz",
        commitHash: "e6460ca9363dc55d68fd9b62f894823cc96b508b",
        subPath: "services/event-cannon/src/contract-projects/ExplorerShowcase",
        budgetBytes: MAX_JOB_LOG_BYTES,
        signal: new AbortController().signal,
      });

      expect(
        files.map(({ path, content }) => [
          path,
          createHash("sha256").update(content).digest("hex"),
        ]),
      ).toEqual([
        [
          "Nargo.toml",
          "40c4ec1e269dd6c260dfddb5d8cbd05624e11070337f6263f9d0cc40c7ea28f0",
        ],
        [
          "src/main.nr",
          "bafccdfd22fb93a8428b4e5eba6bff6351e323c6016fd479ed5efa0e18ac881a",
        ],
        [
          "__repo_root__/LICENSE",
          "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
        ],
      ]);
    }, 60_000);
  },
);
