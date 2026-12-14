import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "./repo.js";

const execFileAsync = promisify(execFile);

/** Images that run no Node service, so nothing in them handles SIGTERM. */
const NOT_NODE_SERVICES = new Set([
  "services/explorer-ui-v2/Dockerfile", // nginx
  "services/event-cannon/Dockerfile.compile-contracts", // compile job image
]);

/** `docker stop`'s default: SIGTERM to PID 1, SIGKILL this many seconds later. */
const GRACE_SECONDS = 10;
const STARTED = "stub-started";
const DONE = "stub-shutdown-complete";
// Each service's handler awaits its clients' disconnects before it exits;
// PID 1 must outlive that wait.
const STUB_ENTRY = `process.on("SIGTERM", () => {
  setTimeout(() => {
    process.stdout.write("${DONE}\\n", () => process.exit(0));
  }, 1000);
});
process.stdout.write("${STARTED}\\n");
setInterval(() => {}, 60000);
`;

const servicesDir = join(REPO_ROOT, "services");

const dockerfiles = readdirSync(servicesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) =>
    readdirSync(join(servicesDir, d.name), { withFileTypes: true })
      .filter(
        (f) =>
          f.isFile() &&
          f.name.startsWith("Dockerfile") &&
          !f.name.endsWith(".dockerignore"),
      )
      .map((f) => ({ service: d.name, file: `services/${d.name}/${f.name}` })),
  );
const images = dockerfiles.filter(({ file }) => !NOT_NODE_SERVICES.has(file));

/** The script the service's `start` runs, relative to the service directory. */
const startEntry = (service: string): string => {
  const pkg = JSON.parse(
    readFileSync(join(servicesDir, service, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  const entry = pkg.scripts?.start
    ?.split(/\s+/)
    .findLast((w) => /\.[cm]?js$/.test(w));
  // The stand-in is written below the mounted WORKDIR.
  if (
    entry === undefined ||
    posix.isAbsolute(entry) ||
    posix.normalize(entry).startsWith("..")
  ) {
    throw new Error(
      `services/${service}: start runs no script inside the service directory`,
    );
  }
  return posix.normalize(entry);
};

/**
 * What `docker run` takes from the final stage: base, WORKDIR, STOPSIGNAL,
 * ENTRYPOINT and CMD. Heredocs, variables, FROM flags and shell form are
 * refused rather than misread.
 */
const finalStage = (file: string) => {
  const lines: string[] = [];
  let pending = "";
  for (const raw of readFileSync(join(REPO_ROOT, file), "utf8").split(
    /\r?\n/,
  )) {
    const line = raw.trim();
    if (line.startsWith("#")) {
      continue;
    }
    pending += ` ${line}`;
    if (!line.endsWith("\\")) {
      lines.push(pending.trim());
      pending = "";
    } else {
      pending = pending.slice(0, -1);
    }
  }
  const refuse = (what: string): never => {
    throw new Error(`${file}: ${what} is not supported by this test`);
  };
  // Any `<<`, whatever the delimiter: a heredoc's lines are file content.
  if (lines.some((l) => l.includes("<<"))) {
    refuse("a heredoc");
  }
  const from = lines.findLastIndex((l) => /^FROM\s/i.test(l));
  if (from === -1) {
    refuse("a Dockerfile without FROM");
  }
  const stage = lines.slice(from);
  const values = (instruction: string) =>
    stage
      .filter((l) => new RegExp(`^${instruction}\\s`, "i").test(l))
      .map((l) => {
        const value = l.slice(instruction.length).trim();
        if (value.includes("$")) {
          refuse(`a variable in ${instruction}`);
        }
        return value;
      });
  const execForm = (instruction: string) => {
    const value = values(instruction).at(-1);
    if (value === undefined) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    if (
      !Array.isArray(parsed) ||
      !parsed.every((w): w is string => typeof w === "string")
    ) {
      return refuse(`${instruction} in shell form`);
    }
    return parsed;
  };
  const [image] = values("FROM")[0].split(/\s+/);
  if (image.startsWith("--")) {
    refuse("a FROM flag");
  }
  const workdirs = values("WORKDIR");
  if (workdirs.length === 0) {
    refuse("an image without WORKDIR (the stand-in is mounted there)");
  }
  return {
    from: image,
    workdir: workdirs.reduce((dir, w) => posix.resolve(dir, w), "/"),
    stopSignal: values("STOPSIGNAL").at(-1),
    entrypoint: execForm("ENTRYPOINT"),
    cmd: execForm("CMD") ?? [],
  };
};

const dockerAvailable =
  spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status ===
  0;

const docker = async (args: readonly string[], timeout = 60_000) => {
  try {
    return await execFileAsync("docker", args, { timeout });
  } catch (e) {
    const { stderr, message } = e as { stderr?: string; message: string };
    const detail = stderr?.trim();
    throw new Error(
      `docker ${args.join(" ")}: ${detail === undefined || detail === "" ? message : detail}`,
    );
  }
};

describe("service images", () => {
  it("are each a Node service this test can run or listed as not one", () => {
    expect(images.length).toBeGreaterThan(0);
    expect(
      images.flatMap(({ service, file }) => {
        try {
          finalStage(file);
          startEntry(service);
          return [];
        } catch (e) {
          return [(e as Error).message];
        }
      }),
    ).toEqual([]);
    expect(
      [...NOT_NODE_SERVICES].filter(
        (file) => !dockerfiles.some((d) => d.file === file),
      ),
    ).toEqual([]);
  });
});

/**
 * A `docker stop` must reach the service's SIGTERM handler, and PID 1 must
 * live until that handler finishes. Only a container shows what PID 1 does
 * with the signal: the image's `yarn` (Yarn 1) as PID 1 passes it on and
 * exits at once, killing the service mid-shutdown. Each image's launch
 * (final-stage base, WORKDIR, STOPSIGNAL, ENTRYPOINT and CMD) runs against a
 * stand-in for the entry its service's `start` script names; the built
 * image's files, ENV and USER are not part of it.
 */
// GitHub's runners have Docker, so there a missing daemon fails rather than skips.
describe.skipIf(!dockerAvailable && process.env.GITHUB_ACTIONS !== "true")(
  "service images stopped with docker stop",
  () => {
    const runDir = join(REPO_ROOT, ".harness", `service-stop-${randomUUID()}`);
    const starts: Promise<unknown>[] = [];
    const containers: string[] = [];

    // Once per base, so the concurrent runs below never pull.
    // An image the parser refuses fails its own case below.
    beforeAll(async () => {
      const bases = new Set(
        images.flatMap(({ file }) => {
          try {
            return [finalStage(file).from];
          } catch {
            return [];
          }
        }),
      );
      for (const base of bases) {
        await docker(["image", "inspect", base], 15_000).catch(() =>
          docker(["pull", "--quiet", base], 300_000),
        );
      }
    }, 600_000);

    afterAll(async () => {
      await Promise.allSettled(starts);
      // `--force` treats an absent container as removed.
      const removal =
        containers.length === 0
          ? undefined
          : await docker(["rm", "--force", ...containers], 120_000).then(
              () => undefined,
              (e: Error) => e,
            );
      rmSync(runDir, { recursive: true, force: true });
      if (removal !== undefined) {
        throw removal;
      }
    }, 200_000);

    // Concurrent tests must assert through their own context's `expect`.
    it.concurrent.for(images)(
      "$file lets the service's SIGTERM handler finish",
      { timeout: 120_000 },
      async ({ service, file }, { expect }) => {
        const { from, workdir, stopSignal, entrypoint, cmd } = finalStage(file);
        const entry = startEntry(service);
        const tree = join(runDir, file.replaceAll("/", "_"));
        mkdirSync(join(tree, dirname(entry)), { recursive: true });
        writeFileSync(join(tree, entry), STUB_ENTRY);
        writeFileSync(
          join(tree, "package.json"),
          readFileSync(join(servicesDir, service, "package.json")),
        );
        const name = `chicmoz-service-stop-test-${randomUUID()}`;
        containers.push(name);
        const [program, ...args] = entrypoint ?? [];
        const start = docker([
          "run",
          "--detach",
          "--name",
          name,
          "--pull",
          "never",
          "--init=false",
          "--network",
          "none",
          "--mount",
          `type=bind,source=${tree},target=${workdir},readonly`,
          "--workdir",
          workdir,
          ...(stopSignal === undefined ? [] : ["--stop-signal", stopSignal]),
          ...(entrypoint === undefined ? [] : ["--entrypoint", program ?? ""]),
          from,
          ...args,
          ...cmd,
        ]);
        starts.push(start);
        await start;
        const logs = async () => {
          const { stdout, stderr } = await docker(["logs", name]);
          return `${stdout}${stderr}`;
        };
        const deadline = Date.now() + 60_000;
        while (!(await logs()).includes(STARTED)) {
          const running = (
            await docker(["inspect", "--format", "{{.State.Running}}", name])
          ).stdout.trim();
          if (running !== "true" || Date.now() > deadline) {
            throw new Error(
              `${file} did not run ${entry}:\n${await logs()}`.trimEnd(),
            );
          }
          await new Promise((r) => setTimeout(r, 200));
        }

        await docker(["stop", "--time", String(GRACE_SECONDS), name]);

        // SIGKILL at the end of the grace period would exit 137.
        expect({
          exitCode: (
            await docker(["inspect", "--format", "{{.State.ExitCode}}", name])
          ).stdout.trim(),
          finished: (await logs()).includes(DONE),
        }).toEqual({ exitCode: "0", finished: true });
      },
    );
  },
);
