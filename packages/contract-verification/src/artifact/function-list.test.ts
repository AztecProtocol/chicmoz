import { type NoirCompiledContract } from "@aztec-labs/aztec.js/abi";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { isFunctionListBoundToOutputs } from "./function-list.js";

const packageRequire = createRequire(import.meta.url);

const readArtifact = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")) as NoirCompiledContract;

// noir-contracts.js includes Lending, with a compiler-added public function;
// aztec-standards holds the artifacts the standard route attaches.
const bundledArtifactDirs = [
  "@aztec-labs/noir-contracts.js/artifacts/token_contract-Token",
  "@aztec-foundation/aztec-standards/target/token_contract-Token.json",
].map((artifact) => dirname(packageRequire.resolve(artifact)));

test("every bundled artifact's function list matches its outputs", () => {
  const files = bundledArtifactDirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => join(dir, file)),
  );
  expect(files.length).toBeGreaterThan(bundledArtifactDirs.length);

  const refused = files.filter(
    (file) => !isFunctionListBoundToOutputs(readArtifact(file)),
  );

  expect(refused).toEqual([]);
});

// No bundled artifact writes this form; the 4.x aztec-standards ones did.
test("an artifact whose outputs write every parameter label with a leading underscore matches", () => {
  const artifact = readArtifact(
    packageRequire.resolve(
      "@aztec-foundation/aztec-standards/target/token_contract-Token.json",
    ),
  );
  const labels = (artifact.outputs.structs.functions ?? []).flatMap((entry) =>
    entry.kind === "struct"
      ? entry.fields.flatMap((field) =>
          field.name === "parameters" && field.type.kind === "struct"
            ? field.type.fields
            : [],
        )
      : [],
  );
  for (const label of labels) {
    label.name = `_${label.name}`;
  }

  expect(labels.length).toBeGreaterThan(0);
  expect(isFunctionListBoundToOutputs(artifact)).toBe(true);
});
