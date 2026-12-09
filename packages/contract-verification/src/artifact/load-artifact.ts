import {
  type ContractArtifact,
  loadContractArtifact,
  type NoirCompiledContract,
} from "@aztec-labs/aztec.js/abi";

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

export const MAX_NAMED = 5;
export const MAX_NAME_LENGTH = 64;

const named = (label: string, names: string[]) =>
  names.length === 0
    ? ""
    : `; ${label} (${names.length}): ${names
        .slice(0, MAX_NAMED)
        .map((name) => printable(name.slice(0, MAX_NAME_LENGTH)))
        .join(", ")}`;

/**
 * Names the functions missing a field the SDK reads before its schema check,
 * where the gap surfaces as a TypeError that names no field: a function's
 * `custom_attributes`, and the `path` of a struct first parameter.
 */
const uncheckedGaps = (parsed: unknown) => {
  const functions = (parsed as { functions?: unknown } | null)?.functions;
  if (!Array.isArray(functions)) {
    return "";
  }
  const withoutAttributes: string[] = [];
  const withoutPath: string[] = [];
  for (const fn of functions as unknown[]) {
    const { name, custom_attributes, abi } = (fn ?? {}) as {
      name?: unknown;
      custom_attributes?: unknown;
      abi?: { parameters?: unknown };
    };
    const label = typeof name === "string" ? name : "(unnamed)";
    if (!Array.isArray(custom_attributes)) {
      withoutAttributes.push(label);
    }
    const parameters = abi?.parameters;
    const first = (Array.isArray(parameters) ? parameters[0] : undefined) as
      | { type?: { kind?: unknown; path?: unknown } }
      | undefined;
    if (first?.type?.kind === "struct" && typeof first.type.path !== "string") {
      withoutPath.push(label);
    }
  }
  return (
    named("functions without custom_attributes", withoutAttributes) +
    named("functions whose first parameter has no struct path", withoutPath)
  );
};

// The SDK's own messages can quote the input, so they stay out of the public message.
const loadParsed = (parsed: unknown): ContractArtifact => {
  try {
    return loadContractArtifact(parsed as NoirCompiledContract);
  } catch (error) {
    throw refusal(
      `the SDK did not load it: ${quoted(error)}${uncheckedGaps(parsed)}`,
    );
  }
};

/** Checks a parsed artifact's shape and loads it with the SDK; throws only the refusal. */
export const loadArtifact = (parsed: unknown): ContractArtifact => {
  checkArtifactShape(parsed);
  return loadParsed(parsed);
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
