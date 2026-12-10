import { spawn } from "child_process";
import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import { logger } from "../../logger.js";
import { JobOutputTooLarge } from "./job-output.js";

export type SourceFile = { path: string; content: string };

/** The commit's sources cannot be published as a listing; the message is public. */
export class SourceListingRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceListingRefused";
  }
}

/** The repository does not serve the commit any more. */
export class CommitUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommitUnavailable";
  }
}

export const GIT_COMMAND_TIMEOUT_MS = 30_000;

// The tree listing's own cap, below any budget, so a tree of very many small
// files is refused before it fills memory: an entry takes at least about 60
// bytes, so this also caps a tree at about 70,000 entries.
const MAX_TREE_BYTES = 4 * 1024 * 1024;
// Budgeted per listed file beside its path and bytes, for the result's framing.
const PER_FILE_BYTES = 64;
// cat-file's header line and trailing line feed per object.
const PER_OBJECT_FRAMING_BYTES = 96;

const TOO_MANY_FILES =
  "The repository's tree holds too many files to list its sources.";
const UNSAFE_PATH =
  "A source file's path holds a control character, a double quote or a backslash, which this service does not list.";

/** git exited with an error; `stderr` is its own text, never published. */
class GitFailed extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitFailed";
  }
}

class StdoutCapPassed extends Error {}

/**
 * Runs git in `cwd` with no configuration but its own and no prompt, writing
 * `input` to its stdin while reading its stdout, so neither pipe blocks the
 * other. Stdout past `maxStdout` bytes, GIT_COMMAND_TIMEOUT_MS or `signal`
 * kills git with the processes it started, and rejects.
 */
const runGit = (
  args: string[],
  cwd: string,
  signal: AbortSignal,
  maxStdout: number,
  input?: Buffer,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // In its own process group: a fetch's transport helper and index-pack
    // inherit the pipes, and `close` waits for every holder, so stopping must
    // reach them too.
    const child = spawn("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      detached: true,
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let stderr = "";
    let failure: unknown;
    const stop = (reason: unknown) => {
      failure ??= reason;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group has already exited.
        }
      }
      // A holder outside the group must not keep the call open either.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(
      () =>
        stop(
          new Error(
            `git ${args[0]} timed out after ${GIT_COMMAND_TIMEOUT_MS} ms`,
          ),
        ),
      GIT_COMMAND_TIMEOUT_MS,
    );
    const onAbort = () => stop(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxStdout) {
        stop(new StdoutCapPassed());
      } else {
        chunks.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) {
        stderr += chunk.toString("utf8");
      }
    });
    // git may exit before it has read all of its input.
    child.stdin.on("error", () => undefined);
    child.on("error", stop);
    child.stdin.end(input);
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (failure !== undefined) {
        reject(failure);
      } else if (code !== 0) {
        reject(
          new GitFailed(
            `git ${args[0]} exited with ${code}: ${stderr.trim()}`,
            stderr,
          ),
        );
      } else {
        resolve(Buffer.concat(chunks, length));
      }
    });
  });

type TreeEntry = {
  mode: string;
  type: string;
  oid: string;
  size: number;
  /** Raw bytes, as git stores the name. */
  path: Buffer;
};

const TREE_ENTRY_HEADER =
  /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40}) +(-|\d+)$/;

const parseTree = (listing: Buffer): TreeEntry[] => {
  const entries: TreeEntry[] = [];
  for (let at = 0; at < listing.length; ) {
    const end = listing.indexOf(0, at);
    const tab = listing.indexOf(0x09, at);
    const header =
      end !== -1 && tab !== -1 && tab < end
        ? TREE_ENTRY_HEADER.exec(listing.toString("latin1", at, tab))
        : null;
    if (!header) {
      throw new Error("git ls-tree printed an entry it does not print");
    }
    const [, mode, type, oid, size] = header;
    entries.push({
      mode,
      type,
      oid,
      size: size === "-" ? 0 : Number(size),
      path: listing.subarray(tab + 1, end),
    });
    at = end + 1;
  }
  return entries;
};

/** A regular file: links (120000) and submodules (160000) are never listed. */
const isRegularBlob = ({ type, mode }: TreeEntry) =>
  type === "blob" && (mode === "100644" || mode === "100755");

/** A control character, a double quote or a backslash. */
const hasUnsafeByte = (bytes: Buffer) =>
  bytes.some(
    (byte) => byte < 0x20 || byte === 0x7f || byte === 0x22 || byte === 0x5c,
  );

const baseName = (entryPath: string) =>
  entryPath.slice(entryPath.lastIndexOf("/") + 1);

/**
 * The regular `*.nr` and `Nargo.toml` files of a recursive tree, as the job's
 * cleanup leaves them: no file under a `target` directory beside an entry
 * named Nargo.toml of any type, or at the tree's root, which is the compile
 * directory. Sorted by their bytes, as `sort` under LC_ALL=C orders them.
 */
const selectSources = (entries: TreeEntry[]): TreeEntry[] => {
  // Paths as latin1, one character per byte, so "/" splits them exactly.
  const manifestDirs = new Set([""]);
  for (const entry of entries) {
    const entryPath = entry.path.toString("latin1");
    if (baseName(entryPath) === "Nargo.toml") {
      manifestDirs.add(
        entryPath.slice(0, Math.max(0, entryPath.lastIndexOf("/"))),
      );
    }
  }
  const underOutputDir = (parts: string[]) =>
    parts.some(
      (part, at) =>
        at < parts.length - 1 &&
        part === "target" &&
        manifestDirs.has(parts.slice(0, at).join("/")),
    );

  const selected = entries.filter((entry) => {
    const entryPath = entry.path.toString("latin1");
    const name = baseName(entryPath);
    return (
      isRegularBlob(entry) &&
      (name.endsWith(".nr") || name === "Nargo.toml") &&
      !underOutputDir(entryPath.split("/"))
    );
  });
  if (selected.some(({ path: bytes }) => hasUnsafeByte(bytes))) {
    throw new SourceListingRefused(UNSAFE_PATH);
  }
  return selected.sort((a, b) => Buffer.compare(a.path, b.path));
};

const LICENCE_NAME = /^licen[cs]e(\..*)?$/is;
const LICENCE_PREFIX = Buffer.from("__repo_root__/");

// Unlike a source path, a licence name with an unsafe byte is skipped, not refused.
const selectLicences = (rootEntries: TreeEntry[]): TreeEntry[] =>
  rootEntries
    .filter(
      (entry) =>
        isRegularBlob(entry) &&
        LICENCE_NAME.test(entry.path.toString("latin1")) &&
        !hasUnsafeByte(entry.path),
    )
    .sort((a, b) => Buffer.compare(a.path, b.path))
    .map((entry) => ({
      ...entry,
      path: Buffer.concat([LICENCE_PREFIX, entry.path]),
    }));

const readBlobs = async (
  files: TreeEntry[],
  cwd: string,
  signal: AbortSignal,
): Promise<SourceFile[]> => {
  if (files.length === 0) {
    return [];
  }
  const output = await runGit(
    ["cat-file", "--batch"],
    cwd,
    signal,
    files.reduce((sum, { size }) => sum + size + PER_OBJECT_FRAMING_BYTES, 0),
    Buffer.from(files.map(({ oid }) => `${oid}\n`).join("")),
  );
  let at = 0;
  const contents = files.map(({ oid, size, path: bytes }) => {
    const headerEnd = output.indexOf(0x0a, at);
    const from = headerEnd + 1;
    if (
      headerEnd === -1 ||
      output.toString("latin1", at, headerEnd) !== `${oid} blob ${size}` ||
      output[from + size] !== 0x0a
    ) {
      throw new Error(`git cat-file did not return blob ${oid} as listed`);
    }
    at = from + size + 1;
    return {
      path: bytes.toString("utf8"),
      content: output.toString("utf8", from, from + size),
    };
  });
  if (at !== output.length) {
    throw new Error("git cat-file returned more than was asked");
  }
  return contents;
};

/**
 * The sources of `subPath` (the repository root when undefined) at
 * `commitHash`, read from a depth-1 fetch of that commit with no working tree,
 * then the repository root's licences as `__repo_root__/<name>`. `commitHash`
 * is a 40-hex SHA-1 id and `subPath` a canonical repository-relative path.
 * Throws JobOutputTooLarge when the tree's sizes pass `budgetBytes`, before
 * the selected files are read; SourceListingRefused for a tree it does not
 * list; CommitUnavailable when the remote does not serve the commit; any
 * other error when git fails, times out or `signal` aborts.
 */
export const listSourcesAt = async ({
  githubUrl,
  commitHash,
  subPath,
  budgetBytes,
  signal,
}: {
  githubUrl: string;
  commitHash: string;
  subPath?: string;
  budgetBytes: number;
  signal: AbortSignal;
}): Promise<SourceFile[]> => {
  signal.throwIfAborted();
  const dir = await mkdtemp(path.join(os.tmpdir(), "source-listing-"));
  try {
    await runGit(["init", "--quiet"], dir, signal, 64 * 1024);
    try {
      await runGit(
        [
          "fetch",
          "--quiet",
          "--depth",
          "1",
          "--no-tags",
          "--",
          githubUrl,
          commitHash,
        ],
        dir,
        signal,
        64 * 1024,
      );
    } catch (error) {
      if (
        error instanceof GitFailed &&
        /not our ref|couldn't find remote ref|unadvertised object/i.test(
          error.stderr,
        )
      ) {
        throw new CommitUnavailable(
          `The repository does not serve commit ${commitHash}`,
        );
      }
      throw error;
    }
    // No `--` before the tree-ish: in ls-tree it would start the pathspecs. A
    // 40-hex commit id never reads as an option.
    const listTree = async (treeish: string, recursive: boolean) => {
      try {
        return parseTree(
          await runGit(
            [
              "ls-tree",
              ...(recursive ? ["-r", "-t"] : []),
              "-l",
              "-z",
              treeish,
            ],
            dir,
            signal,
            MAX_TREE_BYTES,
          ),
        );
      } catch (error) {
        throw error instanceof StdoutCapPassed
          ? new SourceListingRefused(TOO_MANY_FILES)
          : error;
      }
    };
    const files = [
      ...selectSources(
        await listTree(subPath ? `${commitHash}:${subPath}` : commitHash, true),
      ),
      ...selectLicences(await listTree(commitHash, false)),
    ];
    const total = files.reduce(
      (sum, file) => sum + file.path.length + file.size + PER_FILE_BYTES,
      0,
    );
    if (total > budgetBytes) {
      throw new JobOutputTooLarge(
        `The compile job's source files are ${total} bytes, over the ${budgetBytes} left for them`,
      );
    }
    return await readBlobs(files, dir, signal);
  } finally {
    // Logged only: a leftover directory must not change the result.
    await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
      logger.warn(
        `Could not remove the source listing directory: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
};
