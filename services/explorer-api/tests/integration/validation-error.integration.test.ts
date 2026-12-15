import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type SeededClass,
  classPath,
  instancePath,
  rawArtifact,
  seedClass,
  seedInstance,
  seedStoredArtifact,
} from "./support/contracts.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

const LONE_SURROGATE = "\ud800";

const textIssue = (path: PropertyKey[]) => ({
  status: 400,
  body: {
    message: "Schema validation error",
    errors: [
      {
        code: "custom",
        path,
        message: "Invalid string: must not contain U+0000 or a lone surrogate",
      },
    ],
  },
});

const markVerified = async ({ contractClassId, version }: SeededClass) => {
  const { getDb } = await import("@chicmoz-pkg/postgres-helper");
  const { l2ContractClassRegistered: t } = await import(
    "../../src/svcs/database/schema/l2contract/index.js"
  );
  await getDb()
    .update(t)
    .set({ sourceCodeUrl: "https://github.com/example/verified" })
    .where(and(eq(t.contractClassId, contractClassId), eq(t.version, version)));
};

describe("request validation errors", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  // A number bound: an issue carrying a bigint bound cannot be serialized.
  it("answers 400 with the schema error envelope and its issues", async () => {
    const res = await api.request.get(
      "/l1/contract-events/hourly-counts?hours=0",
    );

    expect({ status: res.status, body: res.body as unknown }).toEqual({
      status: 400,
      body: {
        message: "Schema validation error",
        errors: [
          {
            code: "too_small",
            inclusive: true,
            message: "Too small: expected number to be >=1",
            minimum: 1,
            origin: "number",
            path: ["query", "hours"],
          },
        ],
      },
    });
  });

  // Postgres refuses each of these for the bigint column, which the route
  // answered with a 500.
  it.each([
    {
      version: "1.5",
      issue: {
        expected: "int",
        format: "safeint",
        code: "invalid_type",
        path: ["params", "version"],
        message: "Invalid input: expected int, received number",
      },
    },
    {
      version: "1e20",
      issue: {
        code: "too_big",
        maximum: Number.MAX_SAFE_INTEGER,
        note: "Integers must be within the safe integer range.",
        origin: "int",
        inclusive: true,
        path: ["params", "version"],
        message: `Too big: expected int to be <=${Number.MAX_SAFE_INTEGER}`,
      },
    },
  ])(
    "answers a class version of $version with 400",
    async ({ version, issue }) => {
      const res = await api.request.get(
        `/l2/contract-classes/0x${"ab".repeat(32)}/versions/${version}`,
      );

      expect({ status: res.status, body: res.body as unknown }).toEqual({
        status: 400,
        body: { message: "Schema validation error", errors: [issue] },
      });
    },
  );

  // Postgres text and jsonb cannot hold U+0000, as a stored value or as a
  // query parameter: each of these answered 500 from its query.
  it.each([
    {
      route: "POST verify-source",
      path: ["body", "gitRef"],
      send: async () => {
        const seeded = await seedClass(rawArtifact("lending_contract-Lending"));
        return api.request.post(`${classPath(seeded)}/verify-source`).send({
          githubUrl: "https://github.com/example/nul",
          gitRef: "ma\u0000in",
        });
      },
    },
    {
      route: "GET governance proposal",
      path: ["params", "proposalId"],
      send: () => api.request.get("/l1/governance/proposals/1%002"),
    },
    {
      route: "GET rpc node",
      path: ["params", "rpcNodeName"],
      send: () => api.request.get("/l2/rpc-nodes/a%00b"),
    },
    {
      route: "POST contract instance",
      path: ["body", "verifiedDeploymentArguments", "publicKeysString"],
      // Neither the schema nor the deployment check reads past the seven key
      // fields, so the deployment verifies and its insert holds the rest.
      send: async () => {
        const artifact = rawArtifact(
          "multi_call_entrypoint_contract-MultiCallEntrypoint",
        );
        await seedStoredArtifact(await seedClass(artifact), artifact);
        const { address, deploymentArguments } = await seedInstance(artifact);
        return api.request.post(instancePath(address)).send({
          verifiedDeploymentArguments: {
            ...deploymentArguments,
            publicKeysString: `${deploymentArguments.publicKeysString}${"0".repeat(63)}\u0000`,
          },
        });
      },
    },
  ])(
    "answers $route with a string holding U+0000 with 400 and no fault line",
    async ({ path, send }) => {
      const { logger } = await import("../../src/logger.js");
      const faults = vi.spyOn(logger, "error");
      try {
        const res = await send();

        expect({ status: res.status, body: res.body as unknown }).toEqual(
          textIssue(path),
        );
        expect(faults).not.toHaveBeenCalled();
      } finally {
        faults.mockRestore();
      }
    },
  );

  // The only answers that were 2xx: each route answers without storing the
  // string, so a request holding U+0000 there now gets 400 instead.
  it.each([
    {
      route: "POST verify-source for a class whose source is verified",
      path: ["body", "gitRef"],
      send: async () => {
        const seeded = await seedClass(rawArtifact("amm_contract-AMM"));
        await markVerified(seeded);
        return api.request.post(`${classPath(seeded)}/verify-source`).send({
          githubUrl: "https://github.com/example/nul",
          gitRef: "ma\u0000in",
        });
      },
    },
    {
      route: "POST artifact for a class that holds its artifact",
      path: ["body", "stringifiedArtifactJson"],
      send: async () => {
        const artifact = rawArtifact("crowdfunding_contract-Crowdfunding");
        const seeded = await seedClass(artifact);
        await seedStoredArtifact(seeded, artifact);
        return api.request
          .post(classPath(seeded))
          .send({ stringifiedArtifactJson: "{}\u0000" });
      },
    },
    {
      route: "POST contract instance with a deployerMetadata.contractType",
      path: ["body", "deployerMetadata", "contractType"],
      // The deployer metadata table has no column for it.
      send: async () => {
        const artifact = rawArtifact(
          "multi_call_entrypoint_contract-MultiCallEntrypoint",
        );
        await seedStoredArtifact(await seedClass(artifact), artifact);
        const { address, deploymentArguments } = await seedInstance(artifact);
        return api.request.post(instancePath(address)).send({
          verifiedDeploymentArguments: deploymentArguments,
          deployerMetadata: {
            contractIdentifier: "nul",
            details: "nul",
            creatorName: "nul",
            creatorContact: "nul",
            appUrl: "https://example.com",
            repoUrl: "https://github.com/example/nul",
            contractType: "to\u0000ken",
          },
        });
      },
    },
  ])("answers $route with 400", async ({ path, send }) => {
    const res = await send();

    expect({ status: res.status, body: res.body as unknown }).toEqual(
      textIssue(path),
    );
  });

  // A JSON body carries a lone surrogate as an escape. jsonb refused the
  // constructor arguments, answered 500; the varchar took U+FFFD in its place,
  // answered 200.
  it.each([
    {
      route: "POST contract instance, a constructor argument",
      path: ["body", "verifiedDeploymentArguments", "constructorArgs", 1],
      send: async () => {
        const artifact = rawArtifact("token_contract-Token");
        await seedStoredArtifact(await seedClass(artifact), artifact);
        const { address, deploymentArguments } = await seedInstance(artifact, {
          initializer: {
            name: "constructor",
            args: [`0x${"0".repeat(63)}1`, `To${LONE_SURROGATE}k`, "TK", "18"],
          },
        });
        return api.request
          .post(instancePath(address))
          .send({ verifiedDeploymentArguments: deploymentArguments });
      },
    },
    {
      route: "POST contract instance, deployerMetadata.creatorName",
      path: ["body", "deployerMetadata", "creatorName"],
      send: async () => {
        const artifact = rawArtifact(
          "multi_call_entrypoint_contract-MultiCallEntrypoint",
        );
        await seedStoredArtifact(await seedClass(artifact), artifact);
        const { address, deploymentArguments } = await seedInstance(artifact);
        return api.request.post(instancePath(address)).send({
          verifiedDeploymentArguments: deploymentArguments,
          deployerMetadata: {
            contractIdentifier: "surrogate",
            details: "surrogate",
            creatorName: `cre${LONE_SURROGATE}ator`,
            creatorContact: "surrogate",
            appUrl: "https://example.com",
            repoUrl: "https://github.com/example/surrogate",
          },
        });
      },
    },
  ])(
    "answers $route holding a lone surrogate with 400 and no fault line",
    async ({ path, send }) => {
      const { logger } = await import("../../src/logger.js");
      const faults = vi.spyOn(logger, "error");
      try {
        const res = await send();

        expect({ status: res.status, body: res.body as unknown }).toEqual(
          textIssue(path),
        );
        expect(faults).not.toHaveBeenCalled();
      } finally {
        faults.mockRestore();
      }
    },
  );

  // Only what the schema parses is read: an undeclared key is dropped.
  it("ignores an undeclared query key holding U+0000", async () => {
    const res = await api.request.get("/l1/governance/proposals?x=%00");

    expect(res.status).toBe(200);
  });

  // A URL cannot carry a lone surrogate (its percent-encoding is not UTF-8),
  // so this field is in a JSON body.
  it("ignores an undeclared body field whose name and value hold a lone surrogate", async () => {
    const seeded = await seedClass(rawArtifact("claim_contract-Claim"));
    await markVerified(seeded);

    const res = await api.request
      .post(`${classPath(seeded)}/verify-source`)
      .send({
        githubUrl: "https://github.com/example/surrogate",
        [`ex${LONE_SURROGATE}tra`]: `x${LONE_SURROGATE}`,
      });

    expect(res.status).toBe(200);
  });
});
