import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getAllProtocolContractInstances,
  initializeProtocolContracts,
} from "../../src/utils/protocol-contracts.js";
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

const STANDARD_STAND_IN = "escrow_contract-Escrow";

// The bundled standard artifacts do not load with this SDK, so the standard
// route is handed a compiler output that does.
vi.mock("../../src/utils/standard-contracts.js", async (importOriginal) => {
  const { rawArtifact: raw } = await import("./support/contracts.js");
  return {
    ...(await importOriginal<object>()),
    getContractJson: () => raw(STANDARD_STAND_IN),
  };
});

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

  it("answers a protocol contract instance's height as a string, as its schema says", async () => {
    await initializeProtocolContracts();
    const [protocol] = getAllProtocolContractInstances();

    const res = await api.request.get(instancePath(protocol.address));

    expect([
      res.status,
      (res.body as { blockHeight?: unknown }).blockHeight,
    ]).toEqual([200, "0"]);
  });

  it("answers a standard artifact submission, and its repeat, with the class and its height", async () => {
    const standard = { name: "dripper", version: "4.2.0-aztecnr-rc.2" };
    const seeded = await seedClass(rawArtifact(STANDARD_STAND_IN));
    const submit = () =>
      api.request
        .post(`${classPath(seeded)}/standard-artifact`)
        .send(standard);

    const { blockHash } = (await api.request.get(classPath(seeded))).body as {
      blockHash: string;
    };
    const height = String(await blockHeightOf(blockHash));

    const first = await submit();
    const repeat = await submit();

    expect(
      [first, repeat].map((res) => [
        res.status,
        (res.body as { blockHeight?: unknown }).blockHeight,
      ]),
    ).toEqual([
      [201, height],
      [200, height],
    ]);
  });
});
