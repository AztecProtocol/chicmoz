import {
  loadContractArtifact,
  type NoirCompiledContract,
} from "@aztec-labs/aztec.js/abi";
import ecdsaKAccountArtifactJson from "@aztec-labs/noir-contracts.js/artifacts/ecdsa_k_account_contract-EcdsaKAccount" with { type: "json" };
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  ARTIFACT_REFUSED_MESSAGE,
  ArtifactRefusal,
  checkArtifactShape,
  loadArtifactJson,
  loadStoredArtifactJson,
  MAX_NAME_LENGTH,
  MAX_NAMED,
  QUOTE_HEAD,
  QUOTE_TAIL,
} from "./load-artifact.js";

const bundledArtifactsDir = dirname(
  createRequire(import.meta.url).resolve(
    "@aztec-labs/noir-contracts.js/artifacts/token_contract-Token",
  ),
);

const withNodes = (count: number) => new Array<number>(count - 1).fill(0);

const withDepth = (depth: number) => {
  let value: unknown = [];
  for (let level = 1; level < depth; level++) {
    value = [value];
  }
  return value;
};

const withKeyLength = (length: number) => ({ ["k".repeat(length)]: 0 });

describe("artifact limits", () => {
  test("every bundled noir-contracts.js artifact is within the limits and loads", () => {
    const files = readdirSync(bundledArtifactsDir).filter((file) =>
      file.endsWith(".json"),
    );
    expect(files.length).toBeGreaterThan(0);

    const refused = files.filter((file) => {
      try {
        loadArtifactJson(readFileSync(join(bundledArtifactsDir, file), "utf8"));
        return false;
      } catch {
        return true;
      }
    });

    expect(refused).toEqual([]);
  });

  // The approved ceilings are written out, so a raised limit fails here.
  test.each([
    ["node count", withNodes(120_000), withNodes(120_001)],
    ["depth", withDepth(64), withDepth(65)],
    ["key length", withKeyLength(128), withKeyLength(129)],
  ])(
    "accepts JSON at the %s limit and refuses it one over",
    (_, atLimit, overLimit) => {
      expect(() => checkArtifactShape(atLimit)).not.toThrow();
      expect(() => checkArtifactShape(overLimit)).toThrow(ArtifactRefusal);
    },
  );

  test("loads stored JSON that is over the limits and refuses it as an upload", () => {
    // Serialized again after the SDK loaded it, bytecode is arrays of numbers.
    const stored = JSON.stringify(
      loadContractArtifact(ecdsaKAccountArtifactJson),
    );

    expect(loadStoredArtifactJson(stored).name).toBe("EcdsaKAccount");
    expect(() => checkArtifactShape(JSON.parse(stored))).toThrow(
      ArtifactRefusal,
    );
    expect(() => loadArtifactJson(stored)).toThrow(ArtifactRefusal);
  });

  test.each([
    ["text that is not JSON", "{", "not JSON (1 characters): "],
    ["JSON the SDK cannot load", "{}", "the SDK did not load it: "],
    [
      "JSON over the node count",
      JSON.stringify(withNodes(120_001)),
      "more than 120000 JSON values",
    ],
    [
      "JSON over the depth",
      JSON.stringify(withDepth(65)),
      "deeper than 64 levels",
    ],
    [
      "JSON with a key over the length",
      JSON.stringify(withKeyLength(129)),
      "a key longer than 128 characters",
    ],
  ])(
    "refuses %s with the same message, naming the check only in its reason",
    (_, json, reason) => {
      let thrown: unknown;
      try {
        loadArtifactJson(json);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ArtifactRefusal);
      expect((thrown as ArtifactRefusal).message).toBe(
        ARTIFACT_REFUSED_MESSAGE,
      );
      expect((thrown as ArtifactRefusal).reason.startsWith(reason)).toBe(true);
    },
  );

  const lineSeparator = String.fromCharCode(0x2028);
  test.each([
    [
      "a name with controls, past the read window",
      `a\n\u001b[31m\u009b${lineSeparator}${"x".repeat(5000)}`,
      "a \\u001b[31m\\u009b xxx",
    ],
    ["a name within the read window", "x".repeat(1000), "for xxx"],
    [
      "a name whose start collapses to a space",
      `${"\n".repeat(1000)}${"x".repeat(2000)}`,
      "artifact for  ... xxx",
    ],
  ])(
    "quotes the SDK error for %s as one printable line, cut once",
    (_, name, start) => {
      const artifact = { name };
      let sdkMessage = "";
      try {
        loadContractArtifact(artifact as unknown as NoirCompiledContract);
      } catch (error) {
        sdkMessage = (error as Error).message;
      }
      let thrown: unknown;
      try {
        loadArtifactJson(JSON.stringify(artifact));
      } catch (error) {
        thrown = error;
      }
      const { reason } = thrown as ArtifactRefusal;

      expect(sdkMessage.length).toBeGreaterThan(QUOTE_HEAD + 5 + QUOTE_TAIL);
      expect(reason).toMatch(/^[ -~]*$/);
      expect(reason).toContain(start);
      expect(reason.split(" ... ")).toHaveLength(2);
      expect(reason.endsWith(sdkMessage.slice(-20))).toBe(true);
      expect(reason.length).toBeLessThanOrEqual(
        "the SDK did not load it: ".length + QUOTE_HEAD + 5 + QUOTE_TAIL,
      );
    },
  );

  test("keeps the failing path and message of a long SDK schema error", () => {
    const [first, ...rest] = ecdsaKAccountArtifactJson.functions;
    const parameter = {
      name: "p",
      type: { kind: "nope" },
      visibility: "private",
    };
    const artifact = {
      ...ecdsaKAccountArtifactJson,
      name: "N".repeat(3000),
      functions: [
        { ...first, abi: { ...first.abi, parameters: [parameter] } },
        ...rest,
      ],
    };
    let thrown: unknown;
    try {
      loadArtifactJson(JSON.stringify(artifact));
    } catch (error) {
      thrown = error;
    }
    const { reason } = thrown as ArtifactRefusal;

    expect(reason).toContain(" ... ");
    expect(reason).toContain(
      '"path": [ "functions", 0, "parameters", 0, "type", "kind" ], "message": "Invalid discriminator value',
    );
  });

  const reasonOf = (artifact: unknown) => {
    try {
      loadArtifactJson(JSON.stringify(artifact));
    } catch (error) {
      return (error as ArtifactRefusal).reason;
    }
    throw new Error("loaded");
  };
  const without = (value: object, key: string) => {
    const copy: Record<string, unknown> = { ...value };
    delete copy[key];
    return copy;
  };
  type Fn = (typeof ecdsaKAccountArtifactJson.functions)[number];
  const withFunctions = (edit: (fn: Fn, index: number) => object) => ({
    ...ecdsaKAccountArtifactJson,
    functions: ecdsaKAccountArtifactJson.functions.map(edit),
  });

  test.each([
    [
      "custom_attributes",
      withFunctions((fn) => {
        if (fn.name !== "entrypoint") {
          return fn;
        }
        return without(fn, "custom_attributes");
      }),
      "; functions without custom_attributes (1): entrypoint",
    ],
    [
      "the path of a struct first parameter",
      withFunctions((fn) => {
        if (fn.name !== "constructor") {
          return fn;
        }
        const [first, ...others] = fn.abi.parameters;
        const parameters = [
          { ...first, type: without(first.type, "path") },
          ...others,
        ];
        return { ...fn, abi: { ...fn.abi, parameters } };
      }),
      "; functions whose first parameter has no struct path (1): constructor",
    ],
  ])(
    "names the functions missing %s, which the SDK reads unchecked",
    (_, artifact, gap) => {
      const reason = reasonOf(artifact);

      expect(reason).toContain("TypeError: Cannot read properties of undefined");
      expect(reason.endsWith(gap)).toBe(true);
    },
  );

  test("names at most five of them, each cut and printable", () => {
    const [first] = ecdsaKAccountArtifactJson.functions;
    const bare = without(first, "custom_attributes");
    const functions = Array.from({ length: 7 }, (_unused, i) => ({
      ...bare,
      name: `\u001b${"n".repeat(100)}${i}`,
    }));
    const reason = reasonOf({ ...ecdsaKAccountArtifactJson, functions });
    const listed = reason.split(
      "; functions without custom_attributes (7): ",
    )[1];

    expect(reason).toMatch(/^[ -~]*$/);
    expect(listed?.split(", ")).toEqual(
      Array.from({ length: MAX_NAMED }, () =>
        `\\u001b${"n".repeat(MAX_NAME_LENGTH - 1)}`,
      ),
    );
  });
});
