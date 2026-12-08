import { loadContractArtifact } from "@aztec-labs/aztec.js/abi";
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

  test("keeps a quoted error to one escaped line of at most 300 characters", () => {
    const json = `{"a":\n"\u001b[31m${"x".repeat(1000)}`;
    let thrown: unknown;
    try {
      loadArtifactJson(json);
    } catch (error) {
      thrown = error;
    }
    const { reason } = thrown as ArtifactRefusal;
    expect(reason).not.toContain("\n");
    expect(reason).not.toContain("\u001b");
    expect(reason.length).toBeLessThanOrEqual(
      `not JSON (${json.length} characters): `.length + 300,
    );
  });
});
