import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, it } from "vitest";
import { REPO_ROOT } from "./repo.js";

const execFileAsync = promisify(execFile);

/** `docker stop`'s default: SIGTERM to PID 1, SIGKILL this many seconds later. */
const GRACE_SECONDS = 10;
const STARTED = "stub-started";
const DONE = "stub-shutdown-complete";
// Each service's handler awaits its clients' disconnects before it exits;
// PID 1 must outlive that wait.
const STUB_ENTRY = `process.stdout.write("${STARTED}\\n");
process.on("SIGTERM", () => {
  setTimeout(() => {
    process.stdout.write("${DONE}\\n");
    process.exit(0);
  }, 1000);
});
setInterval(() => {}, 60000);
`;

const serviceDir = (service: string) => join(REPO_ROOT, "services", service);

/** The script the service's `start` runs: its last word. */
const startEntry = (service: string): string | undefined => {
  const pkg = JSON.parse(
    readFileSync(join(serviceDir(service), "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  return pkg.scripts?.start?.trim().split(/\s+/).at(-1);
};

/** Every image of a service that has a `start` script. */
const images = readdirSync(join(REPO_ROOT, "services"))
  .filter((service) => startEntry(service) !== undefined)
  .flatMap((service) =>
    ["Dockerfile", "Dockerfile.prod"]
      .filter((file) => existsSync(join(serviceDir(service), file)))
      .map((file) => ({ service, file: `services/${service}/${file}` })),
  );

/** The final stage's base, WORKDIR, ENTRYPOINT and CMD, as Docker applies them. */
const finalStage = (file: string) => {
  const lines = readFileSync(join(REPO_ROOT, file), "utf8")
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((l) => l.trim());
  const stage = lines.slice(lines.findLastIndex((l) => /^FROM\s/i.test(l)));
  const last = (instruction: string) =>
    stage
      .filter((l) => new RegExp(`^${instruction}\\s`, "i").test(l))
      .at(-1)
      ?.slice(instruction.length)
      .trim();
  // Exec form only: JSON.parse rejects shell form.
  const execForm = (instruction: string) => {
    const value = last(instruction);
    return value === undefined ? [] : (JSON.parse(value) as string[]);
  };
  return {
    from: stage[0].split(/\s+/)[1],
    workdir: last("WORKDIR"),
    entrypoint: execForm("ENTRYPOINT"),
    cmd: execForm("CMD"),
  };
};

const dockerAvailable =
  spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status ===
  0;

const docker = async (args: readonly string[]) => {
  try {
    const { stdout } = await execFileAsync("docker", args, {
      timeout: 120_000,
    });
    return stdout;
  } catch (e) {
    const { stderr, message } = e as { stderr?: string; message: string };
    throw new Error(`docker ${args[0]}: ${stderr?.trim() ?? message}`);
  }
};

/**
 * A `docker stop` must reach the service's SIGTERM handler, and PID 1 must
 * live until that handler finishes. Only a container shows what PID 1 does
 * with the signal: a Yarn PID 1 passes it on and exits at once, killing the
 * service mid-shutdown. Each image's base, WORKDIR, ENTRYPOINT and CMD run
 * against a stand-in for the entry its service's `start` script names.
 */
// GitHub's runners have Docker, so there a missing daemon fails rather than skips.
describe.skipIf(!dockerAvailable && process.env.GITHUB_ACTIONS !== "true")(
  "service images stopped with docker stop",
  () => {
    const runDir = join(REPO_ROOT, ".harness", `service-stop-${randomUUID()}`);
    const containers: string[] = [];

    afterAll(async () => {
      if (containers.length > 0) {
        await docker(["rm", "--force", ...containers]).catch(() => undefined);
      }
      rmSync(runDir, { recursive: true, force: true });
    });

    // Concurrent tests must assert through their own context's `expect`.
    it.concurrent.for(images)(
      "$file lets the service's SIGTERM handler finish",
      { timeout: 120_000 },
      async ({ service, file }, { expect }) => {
        const { from, workdir, entrypoint, cmd } = finalStage(file);
        const entry = startEntry(service) ?? "";
        if (workdir === undefined) {
          throw new Error(`${file} sets no WORKDIR`);
        }
        const tree = join(runDir, file.replaceAll("/", "_"));
        mkdirSync(join(tree, dirname(entry)), { recursive: true });
        writeFileSync(join(tree, entry), STUB_ENTRY);
        writeFileSync(
          join(tree, "package.json"),
          readFileSync(join(serviceDir(service), "package.json")),
        );
        const name = `chicmoz-service-stop-test-${randomUUID()}`;
        containers.push(name);
        const [program, ...args] = entrypoint;
        await docker([
          "run",
          "--detach",
          "--name",
          name,
          "--network",
          "none",
          "--volume",
          `${tree}:${workdir}:ro`,
          "--workdir",
          workdir,
          ...(program === undefined ? [] : ["--entrypoint", program]),
          from,
          ...args,
          ...cmd,
        ]);
        const logs = () => docker(["logs", name]);
        const deadline = Date.now() + 60_000;
        while (!(await logs()).includes(STARTED)) {
          expect(Date.now(), `${file} never ran ${entry}`).toBeLessThan(
            deadline,
          );
          await new Promise((r) => setTimeout(r, 200));
        }

        const stopping = Date.now();
        await docker(["stop", "--time", String(GRACE_SECONDS), name]);
        const stopMs = Date.now() - stopping;

        expect({
          exitCode: (
            await docker(["inspect", "--format", "{{.State.ExitCode}}", name])
          ).trim(),
          finished: (await logs()).includes(DONE),
          beforeGraceEnded: stopMs < GRACE_SECONDS * 1000,
        }).toEqual({ exitCode: "0", finished: true, beforeGraceEnded: true });
      },
    );
  },
);
