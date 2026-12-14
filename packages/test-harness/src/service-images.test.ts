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
    readdirSync(join(servicesDir, d.name))
      .filter((file) => file.startsWith("Dockerfile"))
      .map((file) => ({ service: d.name, file: `services/${d.name}/${file}` })),
  );
const images = dockerfiles.filter(({ file }) => !NOT_NODE_SERVICES.has(file));

/** The script the service's `start` runs. */
const startEntry = (service: string): string | undefined => {
  const pkg = JSON.parse(
    readFileSync(join(servicesDir, service, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  return pkg.scripts?.start?.split(/\s+/).find((w) => /\.[cm]?js$/.test(w));
};

/** What `docker run` takes from the final stage: base, WORKDIR, STOPSIGNAL, ENTRYPOINT and CMD. */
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
  const from = lines.findLastIndex((l) => /^FROM\s/i.test(l));
  if (from === -1) {
    throw new Error(`${file} has no FROM`);
  }
  const stage = lines.slice(from);
  const values = (instruction: string) =>
    stage
      .filter((l) => new RegExp(`^${instruction}\\s`, "i").test(l))
      .map((l) => l.slice(instruction.length).trim());
  // Exec form only: JSON.parse rejects shell form.
  const execForm = (instruction: string) => {
    const value = values(instruction).at(-1);
    return value === undefined ? undefined : (JSON.parse(value) as string[]);
  };
  return {
    from: stage[0]
      .split(/\s+/)
      .slice(1)
      .find((w) => !w.startsWith("--")),
    // The stand-in is mounted here, so an image without one is not modelled.
    workdir:
      values("WORKDIR").length === 0
        ? undefined
        : values("WORKDIR").reduce((dir, w) => posix.resolve(dir, w), "/"),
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
  it("are each a Node service with a start entry or listed as not one", () => {
    expect(images.length).toBeGreaterThan(0);
    expect(
      images.filter(({ service }) => startEntry(service) === undefined),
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
    beforeAll(async () => {
      const bases = new Set(images.map(({ file }) => finalStage(file).from));
      for (const base of bases) {
        if (base === undefined) {
          continue;
        }
        await docker(["image", "inspect", base]).catch(() =>
          docker(["pull", "--quiet", base], 300_000),
        );
      }
    }, 330_000);

    afterAll(async () => {
      await Promise.allSettled(starts);
      const failed: string[] = [];
      for (const name of containers) {
        await docker(["rm", "--force", name]).catch((e: Error) =>
          failed.push(e.message),
        );
      }
      rmSync(runDir, { recursive: true, force: true });
      if (failed.length > 0) {
        throw new Error(`containers not removed:\n${failed.join("\n")}`);
      }
    });

    // Concurrent tests must assert through their own context's `expect`.
    it.concurrent.for(images)(
      "$file lets the service's SIGTERM handler finish",
      { timeout: 120_000 },
      async ({ service, file }, { expect }) => {
        const { from, workdir, stopSignal, entrypoint, cmd } = finalStage(file);
        const entry = startEntry(service);
        if (
          from === undefined ||
          workdir === undefined ||
          entry === undefined
        ) {
          throw new Error(`${file}: no base image, WORKDIR or start entry`);
        }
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
