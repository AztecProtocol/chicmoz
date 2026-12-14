import { type loadContractArtifact } from "@aztec-labs/aztec.js/abi";
import { type getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts";
import {
  ArtifactRefusal,
  type verifyArtifactPayload,
} from "@chicmoz-pkg/contract-verification";
import express from "express";
import supertest from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Pass-through spies: they count the loads, class computations and artifact
// checks the route starts.
const work = vi.hoisted(() => ({
  load: vi.fn<typeof loadContractArtifact>(),
  classOf: vi.fn<typeof getContractClassFromArtifact>(),
  check: vi.fn<typeof verifyArtifactPayload>(),
}));
vi.mock("@aztec-labs/aztec.js/abi", async (importOriginal) => {
  const actual = await importOriginal<{
    loadContractArtifact: typeof loadContractArtifact;
  }>();
  work.load.mockImplementation(actual.loadContractArtifact);
  return { ...actual, loadContractArtifact: work.load };
});
vi.mock("@aztec-labs/aztec.js/contracts", async (importOriginal) => {
  const actual = await importOriginal<{
    getContractClassFromArtifact: typeof getContractClassFromArtifact;
  }>();
  work.classOf.mockImplementation(actual.getContractClassFromArtifact);
  return { ...actual, getContractClassFromArtifact: work.classOf };
});
vi.mock("@chicmoz-pkg/contract-verification", async (importOriginal) => {
  const actual = await importOriginal<{
    verifyArtifactPayload: typeof verifyArtifactPayload;
  }>();
  work.check.mockImplementation(actual.verifyArtifactPayload);
  return { ...actual, verifyArtifactPayload: work.check };
});

const DRIPPER =
  "0x000a28895ddc01c312b2a660446b54667c4a3c4f4cc6142ff3463343a153a5f3";
const OTHER_CLASS = `0x${"0b".repeat(32)}`;

// A registered class without an artifact, whichever id is asked for.
const classReads = vi.hoisted(() => ({ count: 0 }));
const classRow = (contractClassId: string) => ({
  contractClassId,
  version: 1,
  artifactJson: null,
});
vi.mock("../../src/svcs/database/index.js", () => ({
  controllers: {
    l2Contract: {
      getL2RegisteredContractClass: (contractClassId: string) => {
        classReads.count += 1;
        return Promise.resolve(classRow(contractClassId));
      },
      addArtifactData: () =>
        Promise.resolve({ written: true, selectorMap: {} }),
      backfillPublicCallRequestNames: () => Promise.resolve(),
    },
    l2Block: { getLatestHeight: () => Promise.resolve(1n) },
  },
}));
vi.mock("@chicmoz-pkg/redis-helper", () => ({
  getEntry: (keys: unknown[]) =>
    Promise.resolve({ keysStr: keys.join(","), value: null }),
  setEntry: () => Promise.resolve(true),
}));

// The environment module reads this at import.
vi.stubEnv("L2_NETWORK_ID", "SANDBOX");
const { logger } = await import("../../src/logger.js");
const { setup } = await import("../../src/svcs/http-server/express-config.js");

const app = setup(express(), {
  BODY_LIMIT: "1kb",
  PARAMETER_LIMIT: 10,
  NODE_ENV: "test",
});

const submit = (contractClassId: string, name: string) =>
  supertest(app)
    .post(
      `/l2/contract-classes/${contractClassId}/versions/1/standard-artifact`,
    )
    .send({ name, version: "6.0.0" });

const counts = () => [
  work.load.mock.calls.length,
  work.classOf.mock.calls.length,
  work.check.mock.calls.length,
];
// One computation: the class is computed, then the artifact check loads the
// artifact and computes it again.
const ONE_COMPUTATION = [2, 2, 1];

beforeEach(() => {
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  work.load.mockClear();
  work.classOf.mockClear();
  work.check.mockClear();
});

// Each test submits its own standard, so each starts with nothing computed.
describe("the standard-artifact route computes each bundled class once", () => {
  it("a second submission of a standard loads and computes nothing", async () => {
    const first = await submit(DRIPPER, "dripper");
    const computed = counts();
    const second = await submit(DRIPPER, "dripper");

    expect([first.status, computed, second.status, counts()]).toEqual([
      201,
      ONE_COMPUTATION,
      201,
      ONE_COMPUTATION,
    ]);
  });

  it("a class the standard does not match is refused from the cached class id", async () => {
    await submit(OTHER_CLASS, "escrow");
    work.load.mockClear();
    work.classOf.mockClear();
    work.check.mockClear();

    const res = await submit(`0x${"0c".repeat(32)}`, "escrow");

    expect([res.status, res.text, counts()]).toEqual([
      400,
      "Incorrect artifact",
      [0, 0, 0],
    ]);
  });

  it("two concurrent first submissions compute the class once", async () => {
    const real = work.classOf.getMockImplementation();
    if (!real) {
      throw new Error("getContractClassFromArtifact is not passed through");
    }
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first computation waits until the second request has asked for
    // the standard too.
    work.classOf.mockImplementationOnce(async (...args) => {
      await held;
      return real(...args);
    });
    classReads.count = 0;

    const answers = Promise.all([
      submit(OTHER_CLASS, "nft"),
      submit(OTHER_CLASS, "nft"),
    ]);
    try {
      await vi.waitFor(() => {
        expect(classReads.count).toBe(2);
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      release();
    }

    expect([(await answers).map((res) => res.status), counts()]).toEqual([
      [400, 400],
      ONE_COMPUTATION,
    ]);
  });

  it("a bundled artifact the check refuses is a server fault, and the next submission computes again", async () => {
    work.check.mockRejectedValueOnce(new ArtifactRefusal("not loaded"));

    const refused = await submit(OTHER_CLASS, "vault_deployer");
    const retried = await submit(OTHER_CLASS, "vault_deployer");

    expect([
      refused.status,
      refused.text,
      retried.status,
      work.check.mock.calls.length,
    ]).toEqual([
      500,
      JSON.stringify({ message: "An internal error occurred" }),
      400,
      2,
    ]);
  });
});
