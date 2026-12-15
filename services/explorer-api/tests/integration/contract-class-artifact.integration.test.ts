import {
  loadContractArtifact,
  type NoirCompiledContract,
} from "@aztec-labs/aztec.js/abi";
import { Fr } from "@aztec-labs/aztec.js/fields";
import {
  ARTIFACT_REFUSED_MESSAGE,
  checkArtifactShape,
} from "@chicmoz-pkg/contract-verification";
import { type ContractStandard } from "@chicmoz-pkg/types";
import { inspect } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  classPath,
  instancePath,
  rawArtifact,
  readClassRow,
  readDeploymentArguments,
  seedClass,
  seedInstance,
  type SeededClass,
  seedStoredArtifact,
  unusedAddress,
  variant,
} from "./support/contracts.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { gate } from "./support/gate.js";

vi.mock(
  "../../src/svcs/database/controllers/l2contract/get-registered-contract-class.js",
  async (importOriginal) => {
    const actual = await importOriginal<{
      getL2RegisteredContractClass: (
        ...args: [string, number, boolean?]
      ) => Promise<unknown>;
    }>();
    const { gate: fileGate } = await import("./support/gate.js");
    return {
      ...actual,
      getL2RegisteredContractClass: fileGate.after(
        actual.getL2RegisteredContractClass,
      ),
    };
  },
);

// When set, the standard route's bundle lookup throws it; otherwise the real one runs.
const standardLookup = vi.hoisted(() => ({
  fault: undefined as Error | undefined,
}));
vi.mock("../../src/utils/standard-contracts.js", async (importOriginal) => {
  const actual = await importOriginal<{
    getVerifiedStandard: (standard: ContractStandard) => Promise<unknown>;
  }>();
  return {
    ...actual,
    getVerifiedStandard: (standard: ContractStandard) => {
      if (standardLookup.fault) {
        throw standardLookup.fault;
      }
      return actual.getVerifiedStandard(standard);
    },
  };
});

// A struct list the SDK's artifact schema refuses inside a nested union, in an
// artifact the size walk accepts; the SDK's error message quotes its record key.
const SDK_MESSAGE_MARKER = "zzmarker7f3a";
const refusedBySdkSchema = (artifact: NoirCompiledContract) => {
  (artifact.outputs.structs as Record<string, unknown>)[SDK_MESSAGE_MARKER] = [
    {
      kind: "struct",
      path: "x::Y",
      fields: [{ name: "f", type: { kind: "unknown" } }],
    },
  ];
  const json = JSON.stringify(artifact);
  expect(() => checkArtifactShape(JSON.parse(json))).not.toThrow();
  expect(() => loadContractArtifact(artifact)).toThrow(SDK_MESSAGE_MARKER);
  return json;
};

const NUL = "\u0000";
const LONE_SURROGATE = "\ud800";

type AbiEntry = { kind: string; path?: string };

// Renames the contract, or one of its functions, and the `outputs` ABI paths
// that name it, and nothing else; the class id covers both. JSON.stringify
// escapes the inserted character, so the request string holds neither.
const renamed = (
  file: string,
  inserted: string,
  functionName?: string,
): NoirCompiledContract => {
  const artifact = rawArtifact(file);
  const from = functionName ?? artifact.name;
  const to = `${from.slice(0, 3)}${inserted}${from.slice(3)}`;
  const entries = (artifact.outputs.structs.functions ?? []) as AbiEntry[];
  const rename = (path: string) =>
    functionName === undefined
      ? path.replace(`${from}::`, `${to}::`)
      : path.replace(`::${from}_abi`, `::${to}_abi`);
  for (const entry of entries) {
    if (entry.path !== undefined) {
      entry.path = rename(entry.path);
    }
  }
  if (functionName === undefined) {
    artifact.name = to;
  } else {
    const fn = artifact.functions.find(({ name }) => name === functionName);
    if (!fn) {
      throw new Error(`no function ${functionName} in ${file}`);
    }
    fn.name = to;
  }
  return artifact;
};

const TOKEN_STANDARD = {
  name: "token",
  version: "6.0.0",
} as ContractStandard;

describe("contract class artifact uploads", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  const verifyDeployment = (
    address: string,
    verifiedDeploymentArguments: Record<string, unknown>,
  ) =>
    api.request
      .post(instancePath(address))
      .send({ verifiedDeploymentArguments });

  it.each([
    [
      "another class's artifact",
      "ecdsa_k_account_contract-EcdsaKAccount",
      () => JSON.stringify(rawArtifact("escrow_contract-Escrow")),
      "Incorrect artifact",
    ],
    [
      "an artifact loaded by the SDK",
      "ecdsa_r_account_contract-EcdsaRAccount",
      () =>
        JSON.stringify(
          loadContractArtifact(
            rawArtifact("ecdsa_r_account_contract-EcdsaRAccount"),
          ),
        ),
      "Artifact must be the raw aztec compile output",
    ],
  ])(
    "answers 400 with the rule for a refused artifact upload (%s)",
    async (_, classFile, upload, text) => {
      const seeded = await seedClass(rawArtifact(classFile));

      const res = await api.request
        .post(classPath(seeded))
        .send({ stringifiedArtifactJson: upload() });

      expect({ status: res.status, text: res.text }).toEqual({
        status: 400,
        text,
      });
      expect((await readClassRow(seeded)).artifactJson).toBeNull();
    },
  );

  it("an artifact upload reads the class from the database, not the cache", async () => {
    const artifact = rawArtifact(
      "schnorr_hardcoded_account_contract-SchnorrHardcodedAccount",
    );
    const seeded = await seedClass(artifact);
    await seedStoredArtifact(seeded, artifact);
    const stored = await readClassRow(seeded);
    // A with-artifact entry holding a row read without the artifact columns.
    const { controllers } = await import("../../src/svcs/database/index.js");
    const { jsonStringify } = await import("@chicmoz-pkg/types");
    const { setEntry } = await import("@chicmoz-pkg/redis-helper");
    await setEntry(
      [
        "l2",
        "contract-classes",
        seeded.contractClassId,
        seeded.version,
        "with-artifact",
      ],
      jsonStringify(
        await controllers.l2Contract.getL2RegisteredContractClass(
          seeded.contractClassId,
          seeded.version,
        ),
      ),
      60,
    );

    const res = await api.request
      .post(classPath(seeded))
      .send({ stringifiedArtifactJson: JSON.stringify(variant(artifact)) });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ artifactJson: stored.artifactJson });
    expect(await readClassRow(seeded)).toEqual(stored);
  });

  it("concurrent artifact uploads keep the first written one", async () => {
    const artifact = rawArtifact("escrow_contract-Escrow");
    const seeded = await seedClass(artifact);
    gate.arm();

    const responses = await Promise.all(
      [artifact, variant(artifact)].map((upload) =>
        api.request
          .post(classPath(seeded))
          .send({ stringifiedArtifactJson: JSON.stringify(upload) }),
      ),
    );

    const { artifactJson } = await readClassRow(seeded);
    expect(responses.map((res) => res.status).sort()).toEqual([200, 201]);
    expect(
      responses.map(
        (res) => (res.body as { artifactJson: string }).artifactJson,
      ),
    ).toEqual([artifactJson, artifactJson]);
  });

  describe("an artifact the SDK's schema refuses", () => {
    it("the class artifact route answers the fixed refusal, not the SDK's message", async () => {
      const artifact = rawArtifact("auth_contract-Auth");
      const seeded = await seedClass(artifact);

      const res = await api.request
        .post(classPath(seeded))
        .send({ stringifiedArtifactJson: refusedBySdkSchema(artifact) });

      expect({ status: res.status, text: res.text }).toEqual({
        status: 400,
        text: ARTIFACT_REFUSED_MESSAGE,
      });
      expect((await readClassRow(seeded)).artifactJson).toBeNull();
    });

    it("the deployment verification route answers the fixed refusal, not the SDK's message", async () => {
      const artifact = rawArtifact(
        "handshake_registry_contract-HandshakeRegistry",
      );
      const seeded = await seedClass(artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        stringifiedArtifactJson: refusedBySdkSchema(artifact),
      });

      expect({ status: res.status, text: res.text }).toEqual({
        status: 400,
        text: ARTIFACT_REFUSED_MESSAGE,
      });
      expect((await readClassRow(seeded)).artifactJson).toBeNull();
      expect(await readDeploymentArguments(address)).toBeUndefined();
    });
  });

  describe("an artifact whose contract or function name holds U+0000 or a lone surrogate", () => {
    // Each answered 500 from the write, except a contract name with a lone
    // surrogate: 201, stored with U+FFFD in its place.
    it.each<[string, string, string, string, string | undefined]>([
      [
        "U+0000",
        "contract name",
        NUL,
        "auth_registry_contract-AuthRegistry",
        undefined,
      ],
      [
        "U+0000",
        "function name",
        NUL,
        "price_feed_contract-PriceFeed",
        "get_price",
      ],
      [
        "a lone surrogate",
        "contract name",
        LONE_SURROGATE,
        "nft_contract-NFT",
        undefined,
      ],
      [
        "a lone surrogate",
        "function name",
        LONE_SURROGATE,
        "token_bridge_contract-TokenBridge",
        "claim_public",
      ],
    ])(
      "the class artifact route refuses %s in its %s",
      async (_what, _place, inserted, file, functionName) => {
        const artifact = renamed(file, inserted, functionName);
        const seeded = await seedClass(artifact);

        const res = await api.request
          .post(classPath(seeded))
          .send({ stringifiedArtifactJson: JSON.stringify(artifact) });

        expect({ status: res.status, text: res.text }).toEqual({
          status: 400,
          text: ARTIFACT_REFUSED_MESSAGE,
        });
        expect((await readClassRow(seeded)).artifactJson).toBeNull();
      },
    );

    // U+0000 answered 500 from the write; a lone surrogate answered 200, stored
    // with U+FFFD in its place.
    it.each([
      ["U+0000", NUL],
      ["a lone surrogate", LONE_SURROGATE],
    ])(
      "the deployment verification route refuses %s in its contract name",
      async (_what, inserted) => {
        const artifact = renamed(
          "multi_call_entrypoint_contract-MultiCallEntrypoint",
          inserted,
        );
        const seeded = await seedClass(artifact);
        const { address, deploymentArguments } = await seedInstance(artifact);

        const res = await verifyDeployment(address, {
          ...deploymentArguments,
          stringifiedArtifactJson: JSON.stringify(artifact),
        });

        expect({ status: res.status, text: res.text }).toEqual({
          status: 400,
          text: ARTIFACT_REFUSED_MESSAGE,
        });
        expect((await readClassRow(seeded)).artifactJson).toBeNull();
        expect(await readDeploymentArguments(address)).toBeUndefined();
      },
    );

    // The file map is not stored as a name: the re-serialized JSON keeps the
    // escape as six ASCII characters.
    it("the class artifact route stores an artifact holding U+0000 only in its file map", async () => {
      const artifact = rawArtifact("private_voting_contract-PrivateVoting");
      const seeded = await seedClass(artifact);
      const [file] = Object.values(artifact.file_map);
      if (!file) {
        throw new Error("the fixture has no file map");
      }
      file.source = `${file.source}${NUL}`;

      const res = await api.request
        .post(classPath(seeded))
        .send({ stringifiedArtifactJson: JSON.stringify(artifact) });

      expect(res.status).toBe(201);
      expect((await readClassRow(seeded)).artifactJson).toBe(
        JSON.stringify(artifact),
      );
    });
  });

  describe("deployment verification", () => {
    it("a deployment verification leaves a stored artifact unchanged", async () => {
      const artifact = rawArtifact("public_checks_contract-PublicChecks");
      const seeded = await seedClass(artifact);
      await seedStoredArtifact(seeded, artifact, TOKEN_STANDARD);
      const stored = await readClassRow(seeded);
      const { address, deploymentArguments } = await seedInstance(artifact);

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        stringifiedArtifactJson: JSON.stringify(variant(artifact)),
      });

      expect(res.status).toBe(200);
      expect(stored).toMatchObject({
        artifactJson: JSON.stringify(artifact),
        standardContractType: TOKEN_STANDARD.name,
      });
      expect(stored.selectorMap).not.toBeNull();
      expect(await readClassRow(seeded)).toEqual(stored);
    });

    it("a deployment verification without an artifact uses the stored one", async () => {
      const artifact = rawArtifact(
        "multi_call_entrypoint_contract-MultiCallEntrypoint",
      );
      const seeded = await seedClass(artifact);
      await seedStoredArtifact(seeded, artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);

      const res = await verifyDeployment(address, deploymentArguments);

      expect(res.status).toBe(200);
      expect(await readDeploymentArguments(address)).toMatchObject({
        salt: deploymentArguments.salt,
        publicKeysString: deploymentArguments.publicKeysString,
      });
    });
  });

  describe("deployment verification storing a first artifact", () => {
    it("a refused deployment verification stores nothing", async () => {
      const artifact = rawArtifact("auth_registry_contract-AuthRegistry");
      const seeded = await seedClass(artifact);
      const { address, deploymentArguments } = await seedInstance(artifact, {
        atAddress: await unusedAddress(artifact),
      });

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        stringifiedArtifactJson: JSON.stringify(artifact),
      });

      expect({ status: res.status, text: res.text }).toEqual({
        status: 400,
        text: "Uploaded data does not lead to correct contract address",
      });
      expect((await readClassRow(seeded)).artifactJson).toBeNull();
      expect(await readDeploymentArguments(address)).toBeUndefined();
    });

    it("a deployment verification stores a first artifact once it is verified", async () => {
      const artifact = rawArtifact(
        "schnorr_initializerless_account_contract-SchnorrInitializerlessAccount",
      );
      const seeded = await seedClass(artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        stringifiedArtifactJson: JSON.stringify(artifact),
      });

      expect(res.status).toBe(200);
      expect(await readClassRow(seeded)).toMatchObject({
        artifactJson: JSON.stringify(artifact),
        artifactContractName: artifact.name,
      });
      expect(await readDeploymentArguments(address)).toMatchObject({
        salt: deploymentArguments.salt,
      });
    });

    it("a deployment verification refuses an artifact of another class", async () => {
      const artifact = rawArtifact("price_feed_contract-PriceFeed");
      const seeded = await seedClass(artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        stringifiedArtifactJson: JSON.stringify(
          rawArtifact("sponsored_fpc_contract-SponsoredFPC"),
        ),
      });

      expect({ status: res.status, text: res.text }).toEqual({
        status: 400,
        text: "Uploaded artifact does not match contract class",
      });
      expect((await readClassRow(seeded)).artifactJson).toBeNull();
      expect(await readDeploymentArguments(address)).toBeUndefined();
    });
  });

  // A line at warn or error must mean the server failed.
  describe("a deployment verification refused with 400 writes no line at warn or error", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      {
        refusal: "an empty publicKeysString",
        artifactFile: "card_game_contract-CardGame",
        upload: (args: Record<string, unknown>) => ({
          ...args,
          publicKeysString: "",
        }),
        text: "Invalid publicKeys length: 0",
        info: "Failed to generate verification payload for contract instance",
      },
      {
        refusal:
          "a constructor argument longer than the initializer search reads",
        artifactFile:
          "simulated_schnorr_account_contract-SimulatedSchnorrAccount",
        upload: (args: Record<string, unknown>) => ({
          ...args,
          constructorArgs: ["1".repeat(8_193)],
        }),
        text: "Uploaded data does not lead to correct contract address",
        info: "stopped at the argumentLength limit",
      },
    ])("$refusal", async ({ artifactFile, upload, text, info }) => {
      const { logger } = await import("../../src/logger.js");
      const artifact = rawArtifact(artifactFile);
      await seedStoredArtifact(await seedClass(artifact), artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);
      const spies = {
        error: vi.spyOn(logger, "error"),
        warn: vi.spyOn(logger, "warn"),
        info: vi.spyOn(logger, "info"),
      };
      // Other services in this process log too; only this instance's lines count.
      const linesAbout = (spy: (typeof spies)["info"]) =>
        spy.mock.calls
          .map((args) => args.join(" "))
          .filter((line) => line.includes(address));

      const res = await verifyDeployment(address, upload(deploymentArguments));

      expect({ status: res.status, text: res.text }).toEqual({
        status: 400,
        text,
      });
      expect([...linesAbout(spies.error), ...linesAbout(spies.warn)]).toEqual(
        [],
      );
      expect(linesAbout(spies.info)).toEqual([expect.stringContaining(info)]);
    });
  });

  // The SDK's message for a field at or above the modulus quotes the field.
  describe("a public keys string the SDK cannot read is refused before it is read", () => {
    const MODULUS =
      "30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001";
    const ISSUES = [
      {
        code: "custom",
        path: ["body", "verifiedDeploymentArguments", "publicKeysString"],
        message:
          "Expected seven 32-byte hex fields after an optional 0x, each below the field modulus",
      },
    ];
    const atModulus = (stored: string) => `0x${MODULUS}${stored.slice(66)}`;

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      {
        refusal: "a field at the field modulus",
        replace: atModulus,
        bodyText: MODULUS,
        toUnusedAddress: false,
      },
      {
        refusal: "text that is not hex, at full length",
        replace: (stored: string) => `0xBODYTEXT${stored.slice(10)}`,
        bodyText: "BODYTEXT",
        toUnusedAddress: false,
      },
      // Checked before the instance is looked up.
      {
        refusal:
          "a field at the field modulus, for an address with no instance",
        replace: atModulus,
        bodyText: MODULUS,
        toUnusedAddress: true,
      },
    ])("$refusal", async ({ replace, bodyText, toUnusedAddress }) => {
      const { logger } = await import("../../src/logger.js");
      const artifact = rawArtifact("card_game_contract-CardGame");
      await seedStoredArtifact(await seedClass(artifact), artifact);
      const seeded = await seedInstance(artifact);
      const { deploymentArguments } = seeded;
      const address = toUnusedAddress
        ? await unusedAddress(artifact)
        : seeded.address;
      const spies = {
        error: vi.spyOn(logger, "error"),
        warn: vi.spyOn(logger, "warn"),
        info: vi.spyOn(logger, "info"),
      };
      const lines = (spy: (typeof spies)["info"]) =>
        spy.mock.calls.map((args) => args.join(" "));

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        publicKeysString: replace(deploymentArguments.publicKeysString),
      });

      expect([res.status, res.headers["content-type"], res.text]).toEqual([
        400,
        "application/json; charset=utf-8",
        JSON.stringify({ message: "Schema validation error", errors: ISSUES }),
      ]);
      // Other services in this process log too; a fault line names the address.
      expect(
        [...lines(spies.error), ...lines(spies.warn)].filter((line) =>
          line.includes(address),
        ),
      ).toEqual([]);
      expect(lines(spies.info)).toContain(JSON.stringify(ISSUES));
      expect(
        inspect(
          Object.values(spies).map((spy) => spy.mock.calls),
          { depth: Infinity },
        ),
      ).not.toContain(bodyText);
    });
  });

  // A fault is answered without its text and logged at error; a refusal stays 4xx.
  describe("a fault on the server answers 500, a refused request stays 4xx", () => {
    const FAULT = [
      500,
      "application/json; charset=utf-8",
      '{"message":"An internal error occurred"}',
    ];

    afterEach(() => {
      standardLookup.fault = undefined;
      vi.restoreAllMocks();
    });

    const faultLinesAbout = async (subject: string) => {
      const { logger } = await import("../../src/logger.js");
      const error = vi.spyOn(logger, "error");
      return () =>
        error.mock.calls
          .map((args) => args.join(" "))
          .filter((line) => line.includes(subject));
    };

    // Each test registers a class no other test in this run uses, so no
    // artifact is stored for it yet.
    it("a deployment check that cannot load the stored artifact", async () => {
      const file = "simulated_ecdsa_account_contract-SimulatedEcdsaAccount";
      const artifact = rawArtifact(file);
      const seeded = await seedClass(artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);
      await seedStoredArtifact(
        seeded,
        JSON.parse(
          refusedBySdkSchema(rawArtifact(file)),
        ) as NoirCompiledContract,
      );
      const faultLines = await faultLinesAbout(address);

      const res = await verifyDeployment(address, deploymentArguments);

      expect([res.status, res.headers["content-type"], res.text]).toEqual(
        FAULT,
      );
      expect(faultLines()).toContainEqual(
        expect.stringContaining(ARTIFACT_REFUSED_MESSAGE),
      );
    });

    it.each([
      {
        submission: "a bundle lookup that fails with a not-found message",
        classFile: "nft_contract-NFT",
        fault: new Error("Contract token version 6.0.0 not found"),
        answer: () => FAULT,
      },
      {
        submission: "a class that is not registered",
        classFile: undefined,
        fault: undefined,
        answer: ({ contractClassId, version }: SeededClass) => [
          404,
          "text/html; charset=utf-8",
          `Contract class ${contractClassId} version ${version} not found`,
        ],
      },
    ])(
      "a standard artifact submission: $submission",
      async ({ classFile, fault, answer }) => {
        const seeded: SeededClass = classFile
          ? await seedClass(rawArtifact(classFile))
          : { contractClassId: Fr.random().toString(), version: 1 };
        standardLookup.fault = fault;
        const faultLines = await faultLinesAbout(seeded.contractClassId);

        const res = await api.request
          .post(`${classPath(seeded)}/standard-artifact`)
          .send(TOKEN_STANDARD);

        const expected = answer(seeded);
        expect([res.status, res.headers["content-type"], res.text]).toEqual(
          expected,
        );
        expect(faultLines().length > 0).toBe(expected[0] === 500);
      },
    );

    // The row's key columns, concatenated as the instance route serves them,
    // decode to other keys; this class already holds its artifact, so the
    // check would run if the keys were accepted.
    it("a deployment verification with the stored keys concatenated as its publicKeysString", async () => {
      const artifact = rawArtifact(
        "multi_call_entrypoint_contract-MultiCallEntrypoint",
      );
      await seedStoredArtifact(await seedClass(artifact), artifact);
      const { address, deploymentArguments } = await seedInstance(artifact);
      const row = await api.request.get(instancePath(address));
      const { publicKeys } = row.body as { publicKeys: Record<string, string> };
      const faultLines = await faultLinesAbout(address);

      const res = await verifyDeployment(address, {
        ...deploymentArguments,
        publicKeysString: `0x${Object.values(publicKeys)
          .map((key) => key.slice(2))
          .join("")}`,
      });

      expect([res.status, res.headers["content-type"], res.text]).toEqual([
        400,
        "text/html; charset=utf-8",
        "Uploaded publicKeys do not match the DB",
      ]);
      expect(faultLines()).toEqual([]);
    });
  });
});
