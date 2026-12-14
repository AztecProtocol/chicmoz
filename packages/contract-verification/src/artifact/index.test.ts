import {
  FunctionSelector,
  getAllFunctionAbis,
  loadContractArtifact,
  type NoirCompiledContract,
} from "@aztec-labs/aztec.js/abi";
import { getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts";
import escrowArtifactJson from "@aztec-labs/noir-contracts.js/artifacts/escrow_contract-Escrow" with { type: "json" };
import publicChecksArtifactJson from "@aztec-labs/noir-contracts.js/artifacts/public_checks_contract-PublicChecks" with { type: "json" };
import { type ChicmozL2ContractClassRegisteredEvent } from "@chicmoz-pkg/types";
import { describe, expect, test } from "vitest";
import {
  ArtifactRefusal,
  generateVerifyArtifactPayload,
  verifyArtifactPayload,
} from "./index.js";

const copy = (json: unknown) => structuredClone(json) as NoirCompiledContract;

const functionNamed = (artifact: NoirCompiledContract, name: string) => {
  const fn = artifact.functions.find((f) => f.name === name);
  if (!fn) {
    throw new Error(`${artifact.name} has no function ${name}`);
  }
  return fn;
};

const outputsEntryOf = (artifact: NoirCompiledContract, name: string) => {
  const entry = artifact.outputs.structs.functions?.find(
    (e) => e.kind === "struct" && e.path === `${artifact.name}::${name}_abi`,
  );
  if (entry?.kind !== "struct") {
    throw new Error(`${artifact.name} has no outputs entry for ${name}`);
  }
  return entry;
};

// Renames a function in its list and in `outputs`, so the function list
// still matches.
const renameFunction = (
  artifact: NoirCompiledContract,
  name: string,
  newName: string,
) => {
  outputsEntryOf(artifact, name).path = `${artifact.name}::${newName}_abi`;
  functionNamed(artifact, name).name = newName;
};

// The registered class as the block listener stores it.
const registeredClassOf = async (artifact: NoirCompiledContract) => {
  const contractClass = await getContractClassFromArtifact(
    loadContractArtifact(artifact),
  );
  return {
    contractClassId: contractClass.id.toString(),
    version: contractClass.version,
    artifactHash: contractClass.artifactHash.toString(),
    privateFunctionsRoot: contractClass.privateFunctionsRoot.toString(),
    packedBytecode: contractClass.packedBytecode,
  } as ChicmozL2ContractClassRegisteredEvent;
};

// Each changes exactly one input of the class id: the private functions
// root, the artifact hash, the public bytecode commitment.
const otherClassIdCases: Array<
  [string, () => { original: unknown; upload: NoirCompiledContract }]
> = [
  [
    "another private function's verification key",
    () => {
      const upload = copy(escrowArtifactJson);
      functionNamed(upload, "constructor").verification_key = functionNamed(
        upload,
        "withdraw",
      ).verification_key;
      return { original: escrowArtifactJson, upload };
    },
  ],
  [
    "another contract name",
    () => {
      const upload = copy(publicChecksArtifactJson);
      upload.name = `${upload.name}Renamed`;
      return { original: publicChecksArtifactJson, upload };
    },
  ],
  [
    "other public bytecode",
    () => {
      const upload = copy(publicChecksArtifactJson);
      const dispatch = functionNamed(upload, "public_dispatch");
      const bytecode = Buffer.from(dispatch.bytecode, "base64");
      bytecode[bytecode.length - 1] ^= 1;
      dispatch.bytecode = bytecode.toString("base64");
      return { original: publicChecksArtifactJson, upload };
    },
  ],
];

// Each keeps the class id: the class id is compared first.
const functionListCases: Array<
  [string, () => { original: unknown; upload: NoirCompiledContract }]
> = [
  [
    "another public function name",
    () => {
      const upload = copy(publicChecksArtifactJson);
      functionNamed(upload, "check_timestamp").name = "check_time";
      return { original: publicChecksArtifactJson, upload };
    },
  ],
  [
    "another parameter label",
    () => {
      const upload = copy(escrowArtifactJson);
      const recipient = functionNamed(upload, "withdraw").abi.parameters.find(
        (param) => param.name === "recipient",
      );
      if (!recipient) {
        throw new Error("Escrow withdraw has no recipient parameter");
      }
      recipient.name = "to";
      return { original: escrowArtifactJson, upload };
    },
  ],
  [
    "another parameter type of a public function",
    () => {
      const upload = copy(publicChecksArtifactJson);
      functionNamed(upload, "check_block_number").abi.parameters[1].type = {
        kind: "field",
      };
      return { original: publicChecksArtifactJson, upload };
    },
  ],
  [
    "a function removed from the list",
    () => {
      const upload = copy(publicChecksArtifactJson);
      upload.functions = upload.functions.filter(
        (fn) => fn.name !== "check_timestamp",
      );
      return { original: publicChecksArtifactJson, upload };
    },
  ],
  [
    "a function added to the list",
    () => {
      const upload = copy(publicChecksArtifactJson);
      upload.functions.push({
        ...functionNamed(upload, "check_timestamp"),
        name: "check_timestamp_again",
      });
      return { original: publicChecksArtifactJson, upload };
    },
  ],
  [
    "a function renamed to a compiler-added name",
    () => {
      const upload = copy(publicChecksArtifactJson);
      functionNamed(upload, "check_block_number").name =
        "__emit_public_init_nullifier";
      return { original: publicChecksArtifactJson, upload };
    },
  ],
];

// The SDK's own selector computation for one function of an upload.
const sdkSelectorOf = (upload: NoirCompiledContract, name: string) => {
  const fn = getAllFunctionAbis(loadContractArtifact(copy(upload))).find(
    (f) => f.name === name,
  );
  if (!fn) {
    throw new Error(`${upload.name} has no function ${name} once loaded`);
  }
  return FunctionSelector.fromNameAndParameters(fn.name, fn.parameters);
};

// Gives one parameter a tuple type in the function list and in `outputs`, so
// the function list still matches.
const withTupleParameter = (
  artifactJson: unknown,
  name: string,
  parameter: string,
) => {
  const upload = copy(artifactJson);
  const tuple = {
    kind: "tuple" as const,
    fields: [{ kind: "field" as const }],
  };
  const param = functionNamed(upload, name).abi.parameters.find(
    (p) => p.name === parameter,
  );
  const declared = outputsEntryOf(upload, name).fields.find(
    (field) => field.name === "parameters",
  )?.type;
  const declaredParam =
    declared?.kind === "struct"
      ? declared.fields.find((field) => field.name === parameter)
      : undefined;
  if (!param || !declaredParam) {
    throw new Error(`${upload.name} ${name} has no parameter ${parameter}`);
  }
  param.type = tuple;
  declaredParam.type = tuple;
  return upload;
};

// The class id hashes no public function's selector, so the public row keeps
// it; a private function's selector ends the class computation instead.
const unhashableSignatureCases: Array<
  [
    string,
    () => {
      registeredFrom: NoirCompiledContract;
      upload: NoirCompiledContract;
      name: string;
    },
  ]
> = [
  [
    "whitespace in a public function's name",
    () => {
      const upload = copy(publicChecksArtifactJson);
      renameFunction(upload, "check_timestamp", "check timestamp");
      return { registeredFrom: copy(upload), upload, name: "check timestamp" };
    },
  ],
  [
    "whitespace in a private function's name",
    () => {
      const upload = copy(escrowArtifactJson);
      renameFunction(upload, "withdraw", "with draw");
      return {
        registeredFrom: copy(escrowArtifactJson),
        upload,
        name: "with draw",
      };
    },
  ],
  [
    "a tuple parameter in a private function",
    () => ({
      registeredFrom: copy(escrowArtifactJson),
      upload: withTupleParameter(escrowArtifactJson, "withdraw", "amount"),
      name: "withdraw",
    }),
  ],
];

const notCompilerOutputCases: Array<
  [string, (registered: ChicmozL2ContractClassRegisteredEvent) => string]
> = [
  [
    "an artifact loaded by the SDK",
    () => JSON.stringify(loadContractArtifact(copy(publicChecksArtifactJson))),
  ],
  [
    "precomputed hash fields",
    (registered) =>
      JSON.stringify({
        ...copy(publicChecksArtifactJson),
        artifactHash: registered.artifactHash,
      }),
  ],
  [
    "a function carrying functionType",
    () => {
      const upload = copy(publicChecksArtifactJson);
      const fn = functionNamed(upload, "check_timestamp");
      fn.custom_attributes = ["abi_private"];
      fn.abi.return_type = {
        abi_type: { kind: "boolean" },
        visibility: "public",
      };
      return JSON.stringify({
        ...upload,
        functions: upload.functions.map((f) =>
          f === fn ? { ...f, functionType: "public" } : f,
        ),
      });
    },
  ],
  ["a JSON value that is not an object", () => "null"],
];

describe("artifact verification", () => {
  test("accepts raw compiler output whose class id matches the registered class", async () => {
    const registered = await registeredClassOf(copy(publicChecksArtifactJson));

    const result = await verifyArtifactPayload(
      generateVerifyArtifactPayload(copy(publicChecksArtifactJson)),
      registered,
    );

    expect(result).toEqual({
      isMatchingClassId: true,
      artifactContractName: publicChecksArtifactJson.name,
      artifactJson: JSON.stringify(publicChecksArtifactJson),
    });
  });

  test.each(otherClassIdCases)(
    "refuses an artifact whose class id differs from the registered class (%s)",
    async (_, build) => {
      const { original, upload } = build();
      const registered = await registeredClassOf(copy(original));

      const result = await verifyArtifactPayload(
        generateVerifyArtifactPayload(upload),
        registered,
      );

      expect(result).toEqual({
        isMatchingClassId: false,
        reason: "CLASS_ID_MISMATCH",
      });
    },
  );

  test.each(functionListCases)(
    "refuses an artifact whose function list differs from its outputs (%s)",
    async (_, build) => {
      const { original, upload } = build();
      const registered = await registeredClassOf(copy(original));

      const result = await verifyArtifactPayload(
        generateVerifyArtifactPayload(upload),
        registered,
      );

      expect(result).toEqual({
        isMatchingClassId: false,
        reason: "FUNCTION_LIST_MISMATCH",
      });
    },
  );

  test.each(unhashableSignatureCases)(
    "refuses an artifact with a function whose selector the SDK does not compute (%s)",
    async (_, build) => {
      const { registeredFrom, upload, name } = build();
      const registered = await registeredClassOf(registeredFrom);
      await expect(sdkSelectorOf(upload, name)).rejects.toThrow();

      const outcome = await verifyArtifactPayload(
        generateVerifyArtifactPayload(upload),
        registered,
      ).catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(ArtifactRefusal);
      expect((outcome as ArtifactRefusal).reason).toMatch(
        /^(the SDK did not build a signature: |a signature with whitespace)/,
      );
    },
  );

  test("accepts an artifact whose function names are unusual but have a selector", async () => {
    const upload = copy(publicChecksArtifactJson);
    renameFunction(upload, "check_timestamp", "chéck_tímestamp-v2!");
    const registered = await registeredClassOf(copy(upload));
    await expect(
      sdkSelectorOf(upload, "chéck_tímestamp-v2!"),
    ).resolves.toBeInstanceOf(FunctionSelector);

    const result = await verifyArtifactPayload(
      generateVerifyArtifactPayload(upload),
      registered,
    );

    expect(result).toMatchObject({ isMatchingClassId: true });
  });

  // aztec-nr builds a tuple parameter's signature; the SDK does not, and the
  // class id hashes no public selector.
  test("accepts an artifact with a public function whose signature only the compiler builds", async () => {
    const upload = withTupleParameter(
      publicChecksArtifactJson,
      "check_timestamp",
      "value",
    );
    const registered = await registeredClassOf(copy(upload));
    await expect(sdkSelectorOf(upload, "check_timestamp")).rejects.toThrow(
      "Unsupported type: tuple",
    );

    const result = await verifyArtifactPayload(
      generateVerifyArtifactPayload(upload),
      registered,
    );

    expect(result).toMatchObject({ isMatchingClassId: true });
  });

  test.each(notCompilerOutputCases)(
    "refuses an artifact that is not raw compiler output (%s)",
    async (_, build) => {
      const registered = await registeredClassOf(copy(publicChecksArtifactJson));

      const result = await verifyArtifactPayload(
        { stringifiedArtifactJson: build(registered) },
        registered,
      );

      expect(result).toEqual({
        isMatchingClassId: false,
        reason: "NOT_COMPILER_OUTPUT",
      });
    },
  );
});
