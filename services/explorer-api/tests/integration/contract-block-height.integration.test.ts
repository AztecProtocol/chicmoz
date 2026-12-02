import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  blockHeightOf,
  classPath,
  instancePath,
  rawArtifact,
  seedClass,
  seedInstance,
} from "./support/contracts.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

describe("contract block heights", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("serves the height of the registering block with a class, and of the deploying block with an instance", async () => {
    const artifact = rawArtifact("handshake_registry_contract-HandshakeRegistry");
    // Class and instance land in separate blocks of different heights.
    const seeded = await seedClass(artifact);
    const { address } = await seedInstance(artifact);

    const classRes = await api.request.get(classPath(seeded));
    const instanceRes = await api.request.get(instancePath(address));

    type Body = { blockHash: string; blockHeight?: string };
    const classBody = classRes.body as Body;
    const instanceBody = instanceRes.body as Body;
    expect(instanceBody.blockHash).not.toBe(classBody.blockHash);
    expect([
      classRes.status,
      classBody.blockHeight,
      instanceRes.status,
      instanceBody.blockHeight,
    ]).toEqual([
      200,
      String(await blockHeightOf(classBody.blockHash)),
      200,
      String(await blockHeightOf(instanceBody.blockHash)),
    ]);
  });
});
