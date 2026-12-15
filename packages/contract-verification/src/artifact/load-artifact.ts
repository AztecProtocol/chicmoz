import {
  type ContractArtifact,
  type FunctionAbi,
  FunctionType,
  getAllFunctionAbis,
  loadContractArtifact,
  type NoirCompiledContract,
} from "@aztec-labs/aztec.js/abi";
import { decodeFunctionSignature } from "@aztec-labs/stdlib/abi";

// Every JSON value counts as a node; the root is at depth 1.
export const ARTIFACT_MAX_NODES = 120_000;
export const ARTIFACT_MAX_DEPTH = 64;
export const ARTIFACT_MAX_KEY_LENGTH = 128;

/** The one message every artifact refusal carries, whatever its cause. */
export const ARTIFACT_REFUSED_MESSAGE = "Invalid or oversized artifact";

/** An artifact refusal. Its message is the public one; `reason` names the check
 * that refused, for the server log only: it can quote the artifact, as one line
 * of printable ASCII. */
export class ArtifactRefusal extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(ARTIFACT_REFUSED_MESSAGE);
    this.name = "ArtifactRefusal";
    this.reason = reason;
  }
}

const refusal = (reason: string) => new ArtifactRefusal(reason);

export const QUOTE_HEAD = 200;
export const QUOTE_TAIL = 400;

/** Whitespace runs as one space, any other character outside printable ASCII as
 * `\uXXXX`: no line break or terminal control survives. */
const printable = (text: string) =>
  text
    .replace(/\s+/g, " ")
    .replace(
      /[^\x20-\x7e]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );

/**
 * An error as one printable line: its first QUOTE_HEAD and last QUOTE_TAIL
 * characters when it is longer, since the SDK's schema errors name the failing
 * path and message at the end. Reads a bounded slice of a message of any size.
 */
const quoted = (error: unknown) => {
  const name = error instanceof Error ? `${error.name}: ` : "";
  const message = error instanceof Error ? error.message : String(error);
  const cut = " ... ";
  // Each end reads four times what it keeps, as whitespace runs collapse.
  if (message.length > 4 * (QUOTE_HEAD + QUOTE_TAIL)) {
    const head = printable(name + message.slice(0, 4 * QUOTE_HEAD));
    const tail = printable(message.slice(-4 * QUOTE_TAIL));
    return `${head.slice(0, QUOTE_HEAD)}${cut}${tail.slice(-QUOTE_TAIL)}`;
  }
  const text = printable(name + message);
  return text.length <= QUOTE_HEAD + cut.length + QUOTE_TAIL
    ? text
    : `${text.slice(0, QUOTE_HEAD)}${cut}${text.slice(-QUOTE_TAIL)}`;
};

/** Throws the refusal when a parsed value is over a limit. */
export const checkArtifactShape = (root: unknown): void => {
  let nodes = 0;
  const containers: Array<{ value: object; depth: number }> = [];
  const visit = (value: unknown, depth: number) => {
    nodes += 1;
    if (nodes > ARTIFACT_MAX_NODES) {
      throw refusal(`more than ${ARTIFACT_MAX_NODES} JSON values`);
    }
    if (depth > ARTIFACT_MAX_DEPTH) {
      throw refusal(`deeper than ${ARTIFACT_MAX_DEPTH} levels`);
    }
    if (typeof value === "object" && value !== null) {
      containers.push({ value, depth });
    }
  };
  visit(root, 1);
  for (let next = containers.pop(); next; next = containers.pop()) {
    const { value, depth } = next;
    if (Array.isArray(value)) {
      for (const child of value) {
        visit(child, depth + 1);
      }
      continue;
    }
    for (const key of Object.keys(value)) {
      if (key.length > ARTIFACT_MAX_KEY_LENGTH) {
        throw refusal(
          `a key longer than ${ARTIFACT_MAX_KEY_LENGTH} characters`,
        );
      }
      visit((value as Record<string, unknown>)[key], depth + 1);
    }
  }
};

/** Parses artifact JSON; throws the refusal when it is not JSON. */
export const parseArtifactJson = (json: string): unknown => {
  try {
    return JSON.parse(json) as unknown;
  } catch (error) {
    throw refusal(`not JSON (${json.length} characters): ${quoted(error)}`);
  }
};

// The SDK's own messages can quote the input, so they stay out of the public message.
const loadParsed = (parsed: unknown): ContractArtifact => {
  try {
    return loadContractArtifact(parsed as NoirCompiledContract);
  } catch (error) {
    throw refusal(`the SDK did not load it: ${quoted(error)}`);
  }
};

/** Checks a parsed artifact's shape and loads it with the SDK; throws only the refusal. */
export const loadArtifact = (parsed: unknown): ContractArtifact => {
  checkArtifactShape(parsed);
  return loadParsed(parsed);
};

// `FunctionSelector.fromSignature` refuses a signature that matches this
// before it hashes it.
const SIGNATURE_THE_SDK_DOES_NOT_HASH = /\s/;

type SignatureProblem = { kind: "whitespace" | "unbuildable"; reason: string };

const WHITESPACE: SignatureProblem = {
  kind: "whitespace",
  reason: "a signature with whitespace, which the SDK does not hash",
};

/**
 * Why the SDK would not compute `fn`'s selector, or undefined when it would:
 * its `decodeFunctionSignature` throws (`unbuildable`), or the signature has
 * whitespace. The types it builds carry none, so without a signature the name
 * decides. Hashes nothing, so a backend failure cannot pass for a problem.
 */
export const signatureProblem = (
  fn: Pick<FunctionAbi, "name" | "parameters">,
): SignatureProblem | undefined => {
  let signature: string;
  try {
    signature = decodeFunctionSignature(fn.name, fn.parameters);
  } catch (error) {
    return SIGNATURE_THE_SDK_DOES_NOT_HASH.test(fn.name)
      ? WHITESPACE
      : {
          kind: "unbuildable",
          reason: `the SDK did not build a signature: ${quoted(error)}`,
        };
  }
  return SIGNATURE_THE_SDK_DOES_NOT_HASH.test(signature)
    ? WHITESPACE
    : undefined;
};

/**
 * Throws the refusal when the SDK would not compute the selector of one of a
 * loaded artifact's functions, except a public function whose signature it
 * cannot build. aztec-nr builds some signatures the SDK does not, such as a
 * tuple parameter's; the class id hashes no public selector, and the
 * deployment check skips such a function.
 */
export const checkFunctionSignatures = (artifact: ContractArtifact): void => {
  for (const fn of getAllFunctionAbis(artifact)) {
    const problem = signatureProblem(fn);
    const compilerOnly =
      problem?.kind === "unbuildable" &&
      fn.functionType === FunctionType.PUBLIC;
    if (problem && !compilerOnly) {
      throw refusal(problem.reason);
    }
  }
};

// The explorer stores these names as text and jsonb. Postgres holds U+0000 in
// neither and refuses a lone surrogate in jsonb; in text, UTF-8 encoding puts
// U+FFFD in its place. The JSON can carry both escaped; no Noir identifier
// contains either.
const isStorableName = (name: string) =>
  name.isWellFormed() && !name.includes("\u0000");

/**
 * Throws the refusal when the contract name or a function name holds U+0000
 * or a lone surrogate.
 */
export const checkStoredNames = (artifact: ContractArtifact): void => {
  if (!isStorableName(artifact.name)) {
    throw refusal("a contract name holding U+0000 or a lone surrogate");
  }
  if (getAllFunctionAbis(artifact).some((fn) => !isStorableName(fn.name))) {
    throw refusal("a function name holding U+0000 or a lone surrogate");
  }
};

/** Parses, checks and loads artifact JSON; throws only the refusal. */
export const loadArtifactJson = (json: string): ContractArtifact =>
  loadArtifact(parseArtifactJson(json));

/**
 * `loadArtifactJson` without the shape check, for stored JSON or an upload that
 * has already passed it: JSON stored before the limits can be over them and
 * still load.
 */
export const loadStoredArtifactJson = (json: string): ContractArtifact =>
  loadParsed(parseArtifactJson(json));
